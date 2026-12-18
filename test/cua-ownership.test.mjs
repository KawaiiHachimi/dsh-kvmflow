// Ownership and stop-safety regressions for background KVM CUA recordings.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Store } from '../dist/host/store.js';
import { Recorder } from '../dist/host/recorder.js';
import { SmartRecorder } from '../dist/host/smart.js';
import { Runner } from '../dist/host/runner.js';
import { FlowService } from '../dist/host/flow/service.js';
import { KvmCuaRunner } from '../dist/host/kvm-cua.js';
import { handleRpc } from '../dist/host/rpc.js';
import { registerTools } from '../dist/host/tools.js';
import { recordingAgent } from './support/recording-agent.mjs';
import { desktop } from './support/jpeg.mjs';

async function fixture(t, script) {
  const dataDir = mkdtempSync(join(tmpdir(), 'kvmflow-cua-ownership-'));
  const store = new Store({ dataDir });
  store.initSync();
  const added = await store.addDevice({ name: 'Remote', baseUrl: 'http://remote.invalid', token: 'fixture' });
  const device = store.getDevice(added.id);
  const images = await Promise.all([0, 1, 2, 3].map(button => desktop(80, { button })));
  let picture = 0;
  const trace = { snapshots: 0, controls: [] };
  const client = {
    async snapshot() {
      trace.snapshots++;
      return { data: images[Math.min(picture, images.length - 1)], capturedAt: Date.now() };
    },
    async control(events, check) {
      check?.();
      trace.controls.push(events);
      picture = (picture + 1) % images.length || 1;
    },
  };
  const clientFor = selected => {
    assert.equal(selected.id, device.id);
    return client;
  };
  const services = {
    attachments: { saveImage: async ({ data }) => ({ attachmentId: 'img', width: 640, height: 360, mediaType: 'image/jpeg', bytes: data.length }) },
    agentDefaultModel: { currentSelection: () => ({ provider: 'mock', model: 'mock' }) },
    llm: { resolveModelInfo: async () => ({ inputModalities: ['text', 'image'], reasoning: { efforts: [] } }) },
  };
  const native = recordingAgent(script);
  Object.assign(services, native.services);
  const calls = new Map();
  const ctx = {
    get: key => services[key],
    tools: { register: definition => calls.set(definition.name, definition.execute) },
  };
  const recorder = new Recorder({ store, clientFor });
  const smart = new SmartRecorder({ store, recorder });
  const cua = new KvmCuaRunner({ ctx, store, recorder, clientFor });
  const runner = new Runner({ ctx, store, clientFor, controls: recorder.controls });
  const flows = new FlowService(store);
  const deps = { ctx, store, recorder, smart, cua, runner, flows, clientFor };
  const tool = registerTools(deps);
  t.after(() => {
    cua.dispose();
    smart.dispose();
    recorder.dispose();
    runner.dispose();
    rmSync(dataDir, { recursive: true, force: true });
  });
  const rpc = (name, args) => handleRpc(deps, name, args);
  const until = async status => {
    for (let i = 0; i < 800; i++) {
      const view = cua.view();
      if (view?.status === status && (status === 'running' || recorder.current() === undefined)) return view;
      await new Promise(resolve => setTimeout(resolve, 15));
    }
    assert.fail(JSON.stringify({ view: cua.view(), status, controls: trace.controls.length, recording: recorder.current()?.id ?? null }));
  };
  return { device, store, recorder, smart, cua, runner, flows, client, trace, tool, rpc, until, native, deps };
}

test('CUA is an explicitly owned manual-mode recording: input, steps and stop stay exclusive', async t => {
  const action = Promise.withResolvers();
  const f = await fixture(t, [action.promise]);
  try {
    const started = await f.cua.start({ deviceId: f.device.id, goal: 'Ownership fixture', expected: 'Done' });
    assert.equal(started.status, 'running');
    const initial = await f.store.getRecording(started.recordingId);
    assert.equal(initial.mode, 'manual', 'existing manual-mode consumers remain compatible');
    assert.equal(initial.origin, 'kvm-cua');
    assert.equal(initial.reviewRequired, true);

    const state = await f.rpc('state', {});
    assert.equal(state.ok, true);
    assert.equal(state.value.activeRecording.mode, 'manual');
    assert.equal(state.value.activeRecording.origin, 'kvm-cua');
    assert.equal(state.value.controls[f.device.id].source, 'kvm-cua');
    assert.equal(state.value.controls[f.device.id].humanInput, false);
    assert.equal(state.value.controls[f.device.id].recordingId, started.recordingId);
    assert.equal(state.value.cuaSession.status, 'running');

    for (const [method, args] of [
      ['record.stop', {}],
      ['record.markStep', { deviceId: f.device.id, name: 'hijack', description: 'hijack' }],
      ['record.removeLastStep', {}],
      ['record.updateStep', { recordingId: started.recordingId, stepId: 'missing', name: 'hijack', description: 'hijack' }],
    ]) {
      const result = await f.rpc(method, args);
      assert.equal(result.ok, false, method);
      assert.equal(result.error.code, 'kvmflow/CUA_ACTIVE', method);
    }
    const removal = await f.rpc('record.delete', { id: started.recordingId });
    assert.equal(removal.ok, false);
    assert.equal(removal.error.code, 'kvmflow/RECORDING_ACTIVE');
    const input = await f.rpc('screen.control', {
      deviceId: f.device.id,
      events: [['keyboard', 'KeyA', true], ['keyboard', 'KeyA', false]],
    });
    assert.equal(input.ok, false);
    assert.equal(input.error.code, 'kvmflow/CUA_ACTIVE');

    await assert.rejects(f.tool('record_stop', {}), /Background KVM CUA owns this recording/);
    await assert.rejects(f.tool('record_mark_step', { deviceId: f.device.id, name: 'hijack' }), /Background KVM CUA owns this recording/);
    await assert.rejects(f.tool('keyboard', { deviceId: f.device.id, key: 'Enter' }), /Background KVM CUA owns this device/);

    // Observation and reading evidence are not input and must stay available.
    const observed = await f.tool('snapshot', { deviceId: f.device.id, recordingId: started.recordingId, includeImage: false }, { agent: { sessionId: 'observer' } });
    assert.equal(observed.deviceId, f.device.id);
    const status = await f.tool('record_status', {});
    assert.equal(status.active.id, started.recordingId);
    assert.equal(status.active.origin, 'kvm-cua');
    assert.equal(f.trace.controls.length, 0, 'no rejected caller sent input or closed the CUA recording');
    const untouched = await f.store.getRecording(started.recordingId);
    assert.equal(untouched.status, 'recording');
    assert.equal(untouched.events.length, 0);
    assert.equal(untouched.steps.length, 0);
  } finally {
    action.resolve({ action: 'done', summary: 'Ownership verified' });
  }

  const finished = await f.until('completed');
  assert.equal(finished.status, 'completed');
  const stored = await f.store.getRecording(finished.recordingId);
  assert.equal(stored.status, 'stopped');
  assert.equal(stored.origin, 'kvm-cua');
  assert.equal(stored.events.length, 0, 'the blocked manual calls left no events');
  assert.equal(stored.steps.length, 0, 'the blocked manual calls left no steps');
  const idle = await f.rpc('state', {});
  assert.equal(idle.value.activeRecording, undefined);
  assert.equal(idle.value.controls[f.device.id], undefined);

  // The same device is usable immediately after CUA; a new manual recording is distinct.
  const manual = await f.rpc('record.start', { deviceId: f.device.id, name: 'Manual after CUA' });
  assert.equal(manual.ok, true);
  const manualState = await f.rpc('state', {});
  assert.equal(manualState.value.activeRecording.origin, undefined);
  assert.equal(manualState.value.controls[f.device.id].source, 'manual');
  assert.equal(manualState.value.controls[f.device.id].humanInput, true);
  assert.equal(manualState.value.controls[f.device.id].recordingId, manual.value.recording.id);
  const human = await f.rpc('screen.control', {
    deviceId: f.device.id,
    events: [['keyboard', 'KeyB', true], ['keyboard', 'KeyB', false]],
  });
  assert.equal(human.ok, true);
  const stopped = await f.rpc('record.stop', {});
  assert.equal(stopped.ok, true);
  assert.equal(stopped.value.recording.origin, undefined);
  assert.equal(stopped.value.recording.events.length, 2);
  assert.equal(f.trace.controls.length, 1);
});

test('state distinguishes old smart takeover and keeps human input truth tied to the active owner', async t => {
  const f = await fixture(t, []);
  const started = await f.smart.start({ device: f.device, goal: 'State fixture' });
  try {
    assert.equal(started.recording.mode, 'ai');
    assert.equal(started.recording.origin, undefined);
    let state = (await f.rpc('state', {})).value;
    assert.equal(state.controls[f.device.id].source, 'smart');
    assert.equal(state.controls[f.device.id].humanInput, false);
    assert.equal(state.controls[f.device.id].recordingId, started.recording.id);

    await f.smart.takeover('demo');
    state = (await f.rpc('state', {})).value;
    assert.equal(state.smartSession.status, 'human');
    assert.equal(state.controls[f.device.id].source, 'smart');
    assert.equal(state.controls[f.device.id].humanInput, true);

    const takeover = await f.rpc('screen.control', {
      recordingId: started.recording.id,
      controlEpoch: state.smartSession.controlEpoch,
      deviceId: f.device.id,
      events: [['keyboard', 'KeyC', true], ['keyboard', 'KeyC', false]],
    });
    assert.equal(takeover.ok, true);

    await f.smart.handback();
    state = (await f.rpc('state', {})).value;
    assert.equal(state.smartSession.status, 'running');
    assert.equal(state.controls[f.device.id].humanInput, false);
    await f.smart.stop();
    state = (await f.rpc('state', {})).value;
    assert.equal(state.activeRecording, undefined);
    assert.equal(state.controls[f.device.id], undefined);

    // A paused run still admits the operator's existing manual dialog help.
    const releaseRun = f.recorder.controls.acquire(f.device.id, 'run', () => true);
    try {
      state = (await f.rpc('state', {})).value;
      assert.equal(state.controls[f.device.id].source, 'run');
      assert.equal(state.controls[f.device.id].humanInput, true);
      const before = f.trace.controls.length;
      await f.recorder.send(f.device, [['keyboard', 'KeyD', true], ['keyboard', 'KeyD', false]], 'panel', () => {});
      assert.equal(f.trace.controls.length, before + 1);
    } finally {
      releaseRun();
    }
    state = (await f.rpc('state', {})).value;
    assert.equal(state.controls[f.device.id], undefined);
  } finally {
    try { await f.smart.stop(); } catch { /* already stopped in the assertions */ }
  }
});

test('CUA stop during its opening frame cancels cleanly before input or a session remains', async t => {
  const entered = Promise.withResolvers();
  const release = Promise.withResolvers();
  const f = await fixture(t, []);
  const snapshot = f.client.snapshot;
  f.client.snapshot = async () => {
    entered.resolve();
    await release.promise;
    return snapshot();
  };
  const starting = f.cua.start({ deviceId: f.device.id, goal: 'Cancel while starting' });
  await entered.promise;
  const stopping = f.cua.stop();
  release.resolve();
  const [stopped, started] = await Promise.all([stopping, starting]);
  assert.equal(stopped.status, 'stopped');
  assert.equal(started.status, 'stopped');
  assert.equal(f.recorder.current(), undefined);
  assert.equal(f.trace.controls.length, 0);
  const state = await f.rpc('state', {});
  assert.equal(state.ok, true);
  assert.equal(state.value.activeRecording, undefined);
  assert.equal(state.value.controls[f.device.id], undefined);
});

test('CUA stop waits for dispatched input, records it once and cannot leak into the next manual recording', async t => {
  const f = await fixture(t, [{ action: 'click', x: 320, y: 180, target: 'Button', context: 'Window' }]);
  const entered = Promise.withResolvers();
  const release = Promise.withResolvers();
  f.client.control = async events => {
    entered.resolve();
    await release.promise;
    // The transport already passed its pre-dispatch guard: this one real input
    // is in flight when Stop arrives and must be kept, never replayed.
    f.trace.controls.push(events);
  };
  const starting = f.cua.start({ deviceId: f.device.id, goal: 'Stop during input' });
  await entered.promise;
  let stoppedYet = false;
  const stopping = f.cua.stop().then(view => { stoppedYet = true; return view; });
  await new Promise(resolve => setTimeout(resolve, 30));
  assert.equal(stoppedYet, false, 'stop must wait for the in-flight device operation');
  release.resolve();
  const view = await stopping;
  const started = await starting;
  assert.equal(view.status, 'stopped');
  assert.equal(started.status, 'running', 'the initial start result is still its running view');
  await f.until('stopped');
  assert.equal(f.trace.controls.length, 1, 'the in-flight input was sent once and not replayed');
  const recorded = await f.store.getRecording(view.recordingId);
  assert.equal(recorded.status, 'stopped');
  assert.equal(recorded.origin, 'kvm-cua');
  assert.equal(recorded.steps.length, 1);
  assert.ok(recorded.events.some(entry => entry.event[0] === 'mouse_abs' && entry.event[1] === 1));
  assert.equal(recorded.events.filter(entry => entry.event[0] === 'mouse_abs' && entry.event[1] === 1).length, 1);

  const manual = await f.rpc('record.start', { deviceId: f.device.id, name: 'Manual after in-flight stop' });
  assert.equal(manual.ok, true);
  await new Promise(resolve => setTimeout(resolve, 60));
  const next = await f.store.getRecording(manual.value.recording.id);
  assert.equal(next.origin, undefined);
  assert.equal(next.events.length, 0, 'late CUA callbacks never write into the next recording');
  assert.equal(next.steps.length, 0);
  const stopped = await f.rpc('record.stop', {});
  assert.equal(stopped.ok, true);
  assert.equal(f.trace.controls.length, 1, 'stopping/restarting never replayed the old input');
});
