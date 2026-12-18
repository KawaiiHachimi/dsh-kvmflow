// Synthetic review-recording regressions for versioned CUA semantics.
// No device, model or real user data is involved.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Store } from '../dist/host/store.js';
import { CUA_WRITE, Recorder } from '../dist/host/recorder.js';
import { keySteps, summarizeSteps } from '../dist/host/review.js';
import { analyzeSteps } from '../dist/host/draft-progress.js';
import { clickEvents } from '../dist/host/linkr.js';

let sequence = 0;
function recordingWith(events, semantic, extra = {}) {
  const rows = events.map((event, index) => ({
    seq: index + 1, at: 1000 + index, source: 'ai', event, ...(index === 0 && extra.clickTarget ? { clickTarget: extra.clickTarget } : {}),
  }));
  return {
    id: `synthetic-rec-${++sequence}`, name: 'Synthetic', status: 'stopped',
    mode: 'manual', origin: 'kvm-cua', reviewRequired: true,
    createdAt: 1, updatedAt: 1, events: rows,
    steps: [{
      id: `synthetic-step-${sequence}`, name: extra.name ?? 'Synthetic step',
      startSeq: 1, endSeq: rows.length, source: 'ai', createdAt: 1,
      ...(semantic === undefined ? {} : { semantic }),
      ...(extra.observed === undefined ? {} : { observed: extra.observed, description: extra.observed.text }),
      ...(extra.before === undefined ? {} : { before: extra.before }),
      ...(extra.after === undefined ? {} : { after: extra.after }),
    }],
  };
}

const sem = (action, extra = {}) => ({ version: 1, action, kind: 'demonstration', ...extra });
const proposalOf = (events, semantic, extra) => summarizeSteps(recordingWith(events, semantic, extra))[0].proposal;

test('legacy recordings keep the old proposal path while unknown semantic versions are not trusted', () => {
  const legacyEvents = clickEvents(0.4, 0.5).map(event => [...event]);
  const legacy = recordingWith(legacyEvents, undefined, { clickTarget: { target: 'Menu', navigation: true } });
  const oldProposal = summarizeSteps(legacy)[0].proposal;
  assert.equal(oldProposal.type, 'click');
  assert.equal(oldProposal.target, 'Menu');
  assert.equal(oldProposal.navigation, true);

  const future = recordingWith([['mouse_abs', 0, 0.5, 0.5, 0, 0]], { version: 2, action: 'move', kind: 'demonstration' });
  assert.equal(summarizeSteps(future)[0].proposal, undefined, 'an unknown semantic version falls back to events only');
});

test('CUA semantic gestures are recognized from real event timing without guessing targets', () => {
  const singleClick = [
    ['mouse_abs', 0, 0.25, 0.5, 0, 0],
    ['mouse_abs', 1, 0.25, 0.5, 0, 0],
    ['delay', 50],
    ['mouse_abs', 0, 0.25, 0.5, 0, 0],
  ];
  const click = proposalOf(singleClick, sem('click', { target: 'Save', context: 'Dialog' }));
  assert.deepEqual(click, { type: 'click', target: 'Save', context: 'Dialog', button: 'left', count: 1 });
  assert.ok(!('x' in click) && !('y' in click));

  const doubleClick = [
    ...singleClick,
    ['delay', 80],
    ['mouse_abs', 1, 0.25, 0.5, 0, 0],
    ['delay', 50],
    ['mouse_abs', 0, 0.25, 0.5, 0, 0],
  ];
  assert.equal(proposalOf(doubleClick, sem('click', { target: 'Row', context: 'List' })).count, 2);
  assert.equal(proposalOf(singleClick, sem('click', { navigation: true })), undefined, 'coordinates are never a target');
  assert.equal(proposalOf([...singleClick, ['keyboard', 'Enter', true]], sem('click', { target: 'Save' })), undefined, 'mixed gestures are not summarized');

  const singleKey = [['keyboard', 'Enter', true], ['delay', 70], ['keyboard', 'Enter', false]];
  assert.deepEqual(proposalOf(singleKey, sem('press_key')), { type: 'key', key: 'Enter', holdMs: 70 });
  const chord = [
    ['keyboard', 'ControlLeft', true], ['keyboard', 'AltLeft', true], ['delay', 40],
    ['keyboard', 'Delete', true], ['delay', 70], ['keyboard', 'Delete', false],
    ['keyboard', 'AltLeft', false], ['keyboard', 'ControlLeft', false],
  ];
  assert.deepEqual(proposalOf(chord, sem('press_key')), {
    type: 'shortcut', keys: ['ControlLeft', 'AltLeft', 'Delete'], holdMs: 70,
  });
  assert.equal(proposalOf([['keyboard', 'ControlLeft', true]], sem('press_key')), undefined, 'unreleased chords are not summarized');
  assert.equal(proposalOf([['keyboard', 'KeyA', true], ['delay', 60], ['keyboard', 'KeyA', false]], sem('press_key')), undefined, 'plain letter taps are a typed stream');

  const chunked = [['text', 'a'.repeat(24)], ['delay', 45], ['text', 'tail']];
  const text = proposalOf(chunked, sem('type_text', { target: 'Search box', context: 'Window' }));
  assert.deepEqual(text, {
    type: 'text', target: 'Search box', context: 'Window', text: '{{inputs.value1}}', submit: false, chunkSize: 24,
  });
  assert.ok(!JSON.stringify(text).includes('aaaaaaaa'));
  assert.equal(proposalOf(chunked, sem('type_text', { intent: 'Type without a field' })), undefined, 'target is required for a text proposal');

  assert.equal(proposalOf([['mouse_abs', 0, 0.5, 0.25, -4, 2]], sem('scroll')), undefined, 'scroll is evidence only');
  assert.equal(proposalOf(singleClick, sem('click', { target: 'Save' })).target, 'Save');

  assert.equal(proposalOf([['mouse_abs', 0, 0.5, 0.25, 0, 0]], sem('move')), undefined, 'move is not a proposal');

  const dragEvents = [
    ['mouse_abs', 0, 0.2, 0.2, 0, 0], ['delay', 50],
    ['mouse_abs', 1, 0.2, 0.2, 0, 0], ['delay', 60],
    ['mouse_abs', 1, 0.5, 0.5, 0, 0], ['delay', 30],
    ['mouse_abs', 0, 0.8, 0.8, 0, 0],
  ];
  const dragSummary = summarizeSteps(recordingWith(dragEvents, sem('drag')))[0];
  assert.equal(dragSummary.proposal, undefined, 'a drag never becomes a raw press sequence proposal');
  assert.equal(dragSummary.activity.clicks, 0, 'a drag is not reported as a click');
  assert.equal(proposalOf([['mouse_abs', 0, 0.2, 0.2, 0, 0], ['keyboard', 'Escape', true]], sem('drag')), undefined);

  // Offline preflight reuses the evidence without generating coordinate actions.
  const textRecording = recordingWith(chunked, sem('type_text', { context: 'Window' }));
  const textReviewed = keySteps(textRecording);
  const textAnalysis = analyzeSteps(textRecording, textReviewed, textReviewed.map(() => ({})));
  assert.equal(textAnalysis[0].kind, 'text');
  assert.equal(textAnalysis[0].reason, 'FIELD_REQUIRED');
  const scrollRecording = recordingWith([['mouse_abs', 0, 0.5, 0.25, -4, 0]], sem('scroll'));
  const scrollReviewed = keySteps(scrollRecording);
  const scrollAnalysis = analyzeSteps(scrollRecording, scrollReviewed, scrollReviewed.map(() => ({})));
  assert.equal(scrollAnalysis[0].kind, 'scroll');
  assert.equal(scrollAnalysis[0].reason, 'SCROLL_REQUIRED');
  const dragRecording = recordingWith(dragEvents, sem('drag'));
  const dragReviewed = keySteps(dragRecording);
  const dragAnalysis = analyzeSteps(dragRecording, dragReviewed, dragReviewed.map(() => ({})));
  assert.equal(dragAnalysis[0].kind, 'complex');
  assert.equal(dragAnalysis[0].reason, 'NEEDS_REVIEW');

  const observedStep = summarizeSteps(recordingWith(singleClick, sem('click', { target: 'Save' }), {
    observed: { text: 'Dialog closed', shot: 'observed.jpg' }, after: 'after.jpg',
  }))[0];
  assert.equal(observedStep.observed.text, 'Dialog closed');
  assert.equal(observedStep.description, 'Dialog closed');
  assert.equal(observedStep.semantic.target, 'Save');
});

test('keySteps drops a pure semantic move while the raw event stays recorded', () => {
  const recording = recordingWith([['mouse_abs', 0, 0.5, 0.5, 0, 0]], sem('move', { intent: 'Hover toolbar' }), { name: 'Hover toolbar' });
  const steps = keySteps(recording);
  assert.equal(steps.length, 0);
  assert.equal(recording.events.length, 1);
  assert.equal(summarizeSteps(recording)[0].proposal, undefined);
});

test('late semantic after frames and observations are discarded after stop or recording switch', async t => {
  const dataDir = mkdtempSync(join(tmpdir(), 'kvmflow-semantic-'));
  const store = new Store({ dataDir });
  store.initSync();
  t.after(() => rmSync(dataDir, { recursive: true, force: true }));
  const added = await store.addDevice({ name: 'Synthetic', baseUrl: 'http://synthetic.invalid', token: 'fixture' });
  const device = store.getDevice(added.id);
  const client = {
    async snapshot() { return { data: Buffer.from([0xff, 0xd8, 0xff, 0xd9]), capturedAt: Date.now() }; },
    async control() {},
  };
  const recorder = new Recorder({ store, clientFor: () => client });
  t.after(() => recorder.dispose());

  const rec = await recorder.start(device, 'Semantic', 'goal', 'manual', { origin: 'kvm-cua', reviewRequired: true });
  assert.equal(rec.origin, 'kvm-cua');
  assert.equal(rec.reviewRequired, true);
  assert.equal(rec.mode, 'manual');
  const first = await recorder.send(device, [['text', 'public command']], 'agent', () => {}, true, undefined, {
    authority: CUA_WRITE, semantic: sem('type_text', { target: 'Search box', context: 'Window', intent: 'Search' }),
    name: 'Search', before: new Uint8Array([1, 2, 3]),
  });
  assert.ok(first.stepId);
  assert.equal(await recorder.attachAfterFrame(rec.id, first.stepId, new Uint8Array([4, 5, 6]), () => {}, CUA_WRITE), true);
  const second = await recorder.send(device, [['text', 'second public command']], 'agent', () => {}, true, undefined, {
    authority: CUA_WRITE, semantic: sem('type_text', { target: 'Search box', intent: 'Search again' }),
    name: 'Search again', before: new Uint8Array([4, 5, 6]),
  });
  assert.ok(second.stepId);

  await recorder.stop(CUA_WRITE);
  assert.equal(await recorder.attachAfterFrame(rec.id, second.stepId, new Uint8Array([7, 8, 9]), () => {}, CUA_WRITE), false);
  await recorder.observeStep(rec.id, first.stepId, 'Late observation', new Uint8Array([7, 8, 9]), () => {}, CUA_WRITE);
  const stopped = await store.getRecording(rec.id);
  assert.equal(stopped.steps.length, 2);
  assert.equal(stopped.steps[1].after, undefined);
  assert.equal(stopped.steps[1].observed, undefined);
  assert.equal(stopped.steps[0].observed, undefined);
  assert.equal(stopped.steps[0].description, undefined);
  assert.deepEqual(new Uint8Array(await store.readRecordingShot(rec.id, stopped.steps[0].after)), new Uint8Array([4, 5, 6]));

  const next = await recorder.start(device, 'Next', 'next goal', 'manual', { origin: 'kvm-cua', reviewRequired: true });
  assert.equal(await recorder.attachAfterFrame(rec.id, second.stepId, new Uint8Array([9, 9, 9]), () => {}, CUA_WRITE), false);
  await recorder.observeStep(rec.id, first.stepId, 'Old observation', new Uint8Array([9, 9, 9]), () => {}, CUA_WRITE);
  assert.equal((await store.getRecording(next.id)).steps.length, 0);
  assert.equal((await store.getRecording(next.id)).events.length, 0);
  assert.equal((await store.getRecording(rec.id)).steps[1].after, undefined);
  await recorder.stop(CUA_WRITE);
});
