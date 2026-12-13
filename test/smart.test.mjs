// Host-side AI smart recording: recording context, blocking guidance, manual
// takeover/handback, human input locking, and final workflow reporting.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Store } from '../dist/host/store.js';
import { Recorder } from '../dist/host/recorder.js';
import { SmartRecorder } from '../dist/host/smart.js';
import { FlowService } from '../dist/host/flow/service.js';
import { handleRpc } from '../dist/host/rpc.js';

const delay = ms => new Promise(resolve => setTimeout(resolve, ms));

test('smart recording supports guidance, takeover, handback, and workflow reporting', async () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'kvmflow-smart-'));
  const store = new Store({ dataDir });
  store.initSync();
  const devicePublic = await store.addDevice({ name: 'Smart KVM', baseUrl: 'http://192.168.77.7', token: 'smart-test-token' });
  const device = store.getDevice(devicePublic.id);
  const sent = [];
  const client = {
    async snapshot() {
      return { data: Buffer.from([0xff, 0xd8, 0xff, 0xd9]), capturedAt: Date.now() };
    },
    async control(events) {
      sent.push(events);
    },
  };
  const clientFor = () => client;
  const recorder = new Recorder({ store, clientFor });
  const smart = new SmartRecorder({ store, recorder });
  const flows = new FlowService(store);
  const deps = {
    ctx: {},
    store,
    recorder,
    smart,
    runner: { activeRun: () => undefined },
    flows,
    clientFor,
    sessionFor: () => { throw new Error('not used'); },
  };

  try {
    const started = await handleRpc(deps, 'smart.start', {
      deviceId: device.id,
      name: 'Smart task',
      routeHint: 'Settings only',
      goal: 'Open settings and disable updates',
      expected: 'Settings page shows updates disabled',
    });
    assert.equal(started.ok, true);
    assert.match(started.value.prompt, /kvmflow_smart_checkin/);
    assert.match(started.value.prompt, /Open settings and disable updates/);
    assert.match(started.value.prompt, /Settings only/);
    assert.match(started.value.prompt, /Settings page shows updates disabled/);
    assert.equal(started.value.session.status, 'running');
    assert.equal(recorder.current()?.mode, 'ai');

    const state = await handleRpc(deps, 'state', {});
    assert.equal(state.ok, true);
    assert.equal(state.value.smartSession.status, 'running');
    assert.equal(state.value.activeRecording.mode, 'ai');

    const locked = await handleRpc(deps, 'screen.control', { deviceId: device.id, events: [['keyboard', 'Enter', true]] });
    assert.equal(locked.ok, false);
    assert.equal(locked.error.code, 'kvmflow/SMART_LOCKED');

    const access = smart.agent({ recordingId: started.value.recording.id });
    access.observed();
    await access.send([['keyboard', 'Enter', true], ['keyboard', 'Enter', false]]);
    const step = await smart.checkin({
      note: 'Open the menu',
      step: { name: 'Open menu', description: 'Menu with Settings and About is visible' },
    });
    assert.equal(step.control, 'continue');
    assert.equal(recorder.current().steps.length, 1);
    assert.equal(recorder.current().steps[0].source, 'ai');
    assert.match(recorder.current().steps[0].description, /Settings and About/);

    let blockedResolved = false;
    const blocked = smart.checkin({ status: 'blocked', reason: '需要选择语言' }).then(value => {
      blockedResolved = true;
      return value;
    });
    await delay(20);
    assert.equal(blockedResolved, false);
    assert.equal((await handleRpc(deps, 'smart.status', {})).value.session.status, 'blocked');
    assert.equal((await handleRpc(deps, 'smart.status', {})).value.session.blockedReason, '需要选择语言');

    const guided = await handleRpc(deps, 'smart.guidance', { text: '选择简体中文' });
    assert.equal(guided.ok, true);
    const afterGuidance = await blocked;
    assert.equal(afterGuidance.control, 'continue');
    assert.ok(afterGuidance.guidance.includes('选择简体中文'));
    assert.equal((await handleRpc(deps, 'smart.status', {})).value.session.status, 'running');

    await assert.rejects(access.send([['keyboard', 'Enter', true]]), /Control changed/);

    const takeover = await handleRpc(deps, 'smart.takeover', {});
    assert.equal(takeover.ok, true);
    assert.equal(takeover.value.session.status, 'human');
    assert.ok(recorder.current().steps.some(entry => entry.name === '人工接管' && entry.source === 'human'));

    const human = await handleRpc(deps, 'screen.control', { recordingId: started.value.recording.id, controlEpoch: takeover.value.session.controlEpoch, deviceId: device.id, events: [['mouse_abs', 1, 0.5, 0.5, 0, 0]] });
    assert.equal(human.ok, true);
    const lastEvent = recorder.current().events.at(-1);
    assert.equal(lastEvent.source, 'human');

    assert.throws(() => smart.agent({ recordingId: started.value.recording.id }), /Control changed/);
    let humanCheckinDone = false;
    const humanCheckin = smart.checkin({ note: 'wait while human controls' }).then(value => {
      humanCheckinDone = true;
      return value;
    });
    await delay(20);
    assert.equal(humanCheckinDone, false);
    assert.equal((await handleRpc(deps, 'smart.status', {})).value.session.humanEvents, 1);

    const handback = await handleRpc(deps, 'smart.handback', { note: '已关闭弹窗' });
    assert.equal(handback.ok, true);
    assert.equal(handback.value.session.status, 'running');
    const resumed = await humanCheckin;
    assert.equal(humanCheckinDone, true);
    assert.equal(resumed.control, 'continue');
    assert.ok(Array.isArray(resumed.guidance));
    assert.ok(resumed.guidance.some(line => line.includes('人工接管') && line.includes('2 个') && line.includes('已关闭弹窗')));
    assert.equal((await handleRpc(deps, 'smart.status', {})).value.session.pendingGuidance, 0);
    assert.deepEqual(recorder.current().steps.map(step => [step.source, step.startSeq, step.endSeq]), [['ai', 1, 2], ['human', 3, 4]]);
    assert.equal(recorder.current().events.at(-1).event[0], 'mouse_rel');
    const resumedAccess = smart.agent({ recordingId: started.value.recording.id });
    await assert.rejects(resumedAccess.send([['keyboard', 'Enter', true]]), /snapshot/);
    await assert.rejects(smart.checkin({ status: 'done' }), /Verify/);
    await resumedAccess.verified(resumedAccess.expected, true, 'Verified', Buffer.from('frame'), Date.now());

    const done = await smart.checkin({ status: 'done', note: '设置页显示已关闭自动更新' });
    assert.equal(done.control, 'review');
    assert.equal(recorder.current(), undefined);
    const recording = await store.getRecording(done.recordingId);
    assert.equal(recording.status, 'stopped');
    assert.equal(recording.mode, 'ai');
    assert.equal(recording.ai.status, 'completed');
    assert.equal(recording.ai.routeHint, 'Settings only');
    assert.equal(recording.ai.goal, 'Open settings and disable updates');
    assert.equal(recording.ai.expected, 'Settings page shows updates disabled');
    assert.ok(recording.ai.log.some(entry => entry.kind === 'guidance' && entry.text === '选择简体中文'));
    assert.ok(recording.ai.log.some(entry => entry.kind === 'takeover'));
    assert.ok(recording.ai.log.some(entry => entry.kind === 'handback'));
    assert.ok(recording.ai.log.some(entry => entry.kind === 'done'));
    assert.ok(recording.events.some(entry => entry.source === 'human'));
    assert.ok(recording.events.some(entry => entry.source === 'ai'));
    assert.ok(recording.steps.some(entry => entry.source === 'human'));

    await assert.rejects(smart.checkin({ status: 'workflow', workflowId: 'wf-smart-1' }));
    const unrelated = await flows.create({ name: 'Unrelated' });
    await assert.rejects(smart.checkin({ status: 'workflow', workflowId: unrelated.document.id }), /this recording/);
    const generated = await flows.create({ name: 'Generated', recordingId: recording.id });
    const reported = await smart.checkin({ status: 'workflow', workflowId: generated.document.id, note: '工作流已生成' });
    assert.equal(reported.control, 'ok');
    assert.equal((await store.getRecording(done.recordingId)).ai.workflowId, generated.document.id);

    const cleared = await handleRpc(deps, 'smart.clear', {});
    assert.equal(cleared.ok, true);
    const manual = await handleRpc(deps, 'record.start', { deviceId: device.id, name: 'Manual recording' });
    assert.equal(manual.ok, true);
    assert.equal(recorder.current()?.mode, 'manual');
    await handleRpc(deps, 'record.stop', {});

    const second = await smart.start({ device, goal: 'Second smart task' });
    assert.equal(second.session.status, 'running');
    await recorder.stop();
    assert.equal(smart.view()?.status, 'stopped');
    assert.throws(() => smart.agent({ recordingId: second.recording.id }), /ended/);
    assert.equal(smart.agent({ deviceId: device.id }).device.id, device.id);
    const persisted = await store.getRecording(second.recording.id);
    assert.equal(persisted.ai.status, 'stopped');
  } finally {
    smart.dispose();
    recorder.dispose();
    rmSync(dataDir, { recursive: true, force: true });
  }
});
