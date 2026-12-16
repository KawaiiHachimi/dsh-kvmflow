// Exercise real Host entry points with a disposable store and scripted KVM and vision ports.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, readFileSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Store } from '../dist/host/store.js';
import { Recorder } from '../dist/host/recorder.js';
import { SmartRecorder } from '../dist/host/smart.js';
import { Runner } from '../dist/host/runner.js';
import { FlowService } from '../dist/host/flow/service.js';
import { handleRpc } from '../dist/host/rpc.js';
import { registerTools } from '../dist/host/tools.js';
import { recordingAgent } from './support/recording-agent.mjs';

async function setup(t, { allowSecondDevice = false } = {}) {
  const dataDir = mkdtempSync(join(tmpdir(), 'kvmflow-controls-'));
  const store = new Store({ dataDir });
  store.initSync();
  const add = async name => store.getDevice((await store.addDevice({ name, baseUrl: 'http://' + name + '.invalid', token: 'fixture' })).id);
  const other = await add('default');
  const device = await add('selected');
  const trace = [], attachments = [], calls = new Map();
  const client = {
    async snapshot() {
      trace.push('snapshot');
      return { data: Buffer.from([255,216,255,192,0,7,8,0,10,0,20,255,217]), capturedAt: Date.now() };
    },
    async control(events, check) {
      check?.();
      trace.push(events);
    },
  };
  const clientFor = selected => {
    if (!allowSecondDevice) assert.equal(selected.id, device.id, 'must not use the default device');
    return client;
  };
  const services = {
    attachments: { saveImage: async ({ data }) => {
      attachments.push(data);
      return { attachmentId: 'img', width: 20, height: 10, mediaType: 'image/jpeg', bytes: data.length };
    } },
    agentDefaultModel: { currentSelection: () => ({ provider: 'mock', model: 'mock' }) },
    llm: { async *stream() { yield { type: 'text-delta', text: 'PASS\nVerified' }; } },
  };
  const ctx = { get: key => services[key], tools: { register: def => calls.set(def.name, def.execute) } };
  const recorder = new Recorder({ store, clientFor });
  const smart = new SmartRecorder({ store, recorder });
  const runner = new Runner({ ctx, store, clientFor, controls: recorder.controls });
  const flows = new FlowService(store);
  const deps = { ctx, store, recorder, smart, runner, flows, clientFor };
  const { PanelAgent } = await import('../dist/host/panel-agent.js');
  deps.panel = new PanelAgent(deps, registerTools(deps));
  t.after(() => {
    deps.panel.dispose();
    smart.dispose();
    recorder.dispose();
    runner.dispose();
    rmSync(dataDir, { recursive: true, force: true });
  });
  const tool = (name, args, sessionId = 'owner') => calls.get('kvmflow_' + name)(args, { agent: { sessionId } });
  const rpc = (name, args) => handleRpc(deps, name, args);
  const start = async () => {
    const { recording } = await smart.start({ device, goal: 'Open settings', expected: 'Settings is visible' });
    return { recordingId: recording.id };
  };
  return { device, other, start, trace, client, store, smart, flows, recorder, dataDir, attachments, tool, rpc, services, runner };
}

test('smart tools bind to recording, caller and device. Completion needs current evidence for the original goal', async t => {
  const { start, other, tool, trace, smart, store, services } = await setup(t);
  const scope = await start();
  await assert.rejects(tool('keyboard', { key: 'Enter' }), /recordingId/);
  await assert.rejects(tool('snapshot', { ...scope, deviceId: other.id }), /Wrong recording device/);
  await tool('snapshot', scope);
  await assert.rejects(tool('keyboard', { ...scope, key: 'Enter' }, 'another'), /Wrong session/);
  const done = () => tool('smart_checkin', { ...scope, status: 'done' });
  await tool('verify', { ...scope, condition: 'Something unrelated' });
  await assert.rejects(done(), /Verify/);
  await tool('verify', { ...scope, final: true, condition: 'Something unrelated' });
  await tool('keyboard', { ...scope, key: 'Enter' });
  await assert.rejects(done(), /Verify/);
  const verify = () => tool('verify', { ...scope, condition: 'Settings is visible' });
  services.llm.stream = async function* () { yield { type: 'text-delta', text: 'FAIL\nLoading' }; };
  await verify();
  await assert.rejects(done(), /Verify/);
  services.llm.stream = async function* () { yield { type: 'text-delta', text: 'PASS\nReady' }; };
  await verify();
  assert.equal((await done()).control, 'review');
  const recording = await store.getRecording(scope.recordingId);
  assert.equal(recording.ai.verification.condition, 'Settings is visible');
  assert.ok((await store.readRecordingShot(scope.recordingId, recording.ai.verification.shot)).length);
  assert.equal(trace.filter(Array.isArray).length, 1);
  const second = await start();
  await assert.rejects(tool('smart_checkin', { ...scope, status: 'failed' }), /Wrong session/);
  assert.equal(smart.view().recordingId, second.recordingId);
  await smart.stop();
});

test('handoff discards queued input at transport dispatch and rejects stale human and AI commands', async t => {
  const { start, tool, rpc, smart, client, device, trace } = await setup(t);
  const scope = await start();
  await tool('snapshot', scope);
  const entered = Promise.withResolvers(), resume = Promise.withResolvers();
  const send = client.control;
  client.control = async (events, check) => {
    entered.resolve();
    await resume.promise;
    await send(events, check);
  };
  const old = tool('keyboard', { ...scope, key: 'Enter' });
  await entered.promise;
  const transfer = smart.takeover();
  resume.resolve();
  await assert.rejects(old, /Control changed/);
  const { controlEpoch } = await transfer;
  assert.equal(trace.filter(Array.isArray).length, 0);
  const human = () => rpc('screen.control', { ...scope, controlEpoch, deviceId: device.id, events: [['keyboard', 'KeyA', true]] });
  assert.equal((await human()).ok, true);
  const staleDone = tool('smart_checkin', { ...scope, status: 'done', step: { name: 'stale' } });
  await smart.handback();
  assert.equal((await staleDone).control, 'continue');
  assert.deepEqual(trace.filter(Array.isArray).at(-1), [['keyboard', 'KeyA', false]]);
  assert.equal((await human()).ok, false);
  await tool('snapshot', { ...scope, includeImage: false });
  await assert.rejects(tool('keyboard', { ...scope, key: 'Enter' }), /snapshot/);
  await tool('snapshot', scope);
  await tool('keyboard', { ...scope, key: 'Escape' });
  const { recording } = await smart.stop();
  assert.deepEqual(recording.steps.map(step => step.source), ['human', 'ai']);
  assert.ok(!JSON.stringify(recording).includes('stale'));
});

test('non-recorded intervention leaves no input, image, history or AI attachment, including stop during privacy', async t => {
  const { start, tool, rpc, smart, trace, dataDir, attachments, device, store } = await setup(t);
  const scope = await start();
  await tool('snapshot', scope);
  await tool('keyboard', { ...scope, key: 'Enter' });
  for (const [mode, stop] of [['temporary', false], ['private', false], ['private', true]]) {
    const { controlEpoch } = await smart.takeover(mode);
    const marker = 'private-fixture';
    const count = trace.length;
    assert.equal((await rpc('screen.control', { ...scope, controlEpoch, deviceId: device.id, events: [['text', marker]] })).ok, true);
    assert.equal((await rpc('history.add', { text: marker })).ok, false);
    await assert.rejects(tool('snapshot', scope), /Control changed/);
    await assert.rejects(tool('verify', { ...scope, condition: 'Ready' }), /Control changed/);
    await assert.rejects(tool('record_stop', {}), /smart_checkin/);
    if (stop) await smart.stop();
    else await smart.handback(mode === 'private' ? marker : 'dismissed a popup');
    assert.equal(trace.length, count + 1, 'only the actual user input went to the device');
  }
  assert.equal(smart.suppressHistory, false);
  assert.equal(attachments.length, 1);
  const record = await store.getRecording(scope.recordingId);
  assert.equal(record.events.length, 3);
  assert.equal(record.steps.length, 1);
  assert.ok(!readFileSync(join(dataDir, 'recordings', record.id + '.json'), 'utf8').includes('private-fixture'));
  assert.deepEqual(await store.readTextHistory(), []);
  assert.equal(readdirSync(join(dataDir, 'recordings', record.id, 'shots')).length, 1);
});

test('RPC and tool runs and node tests cannot take over the device from an active recording', async t => {
  const { start, rpc, tool, flows, device, smart, recorder } = await setup(t);
  const flow = await flows.create({ name: 'Fixture', deviceId: device.id });
  const args = { id: flow.document.id, workflowId: flow.document.id, nodeId: 'begin' };
  const first = start();
  await assert.rejects(recorder.start(device, 'racing start'), /already active/);
  await first;
  for (const method of ['run.start', 'flow.testNode']) assert.equal((await rpc(method, args)).error.code, 'kvmflow/DEVICE_BUSY');
  for (const name of ['node_test', 'run_start']) await assert.rejects(tool(name, args), /in use/);
  await smart.stop();
  assert.equal((await rpc('flow.testNode', args)).ok, true);
});

test('manual marks keep empty ranges empty. A before frame precedes the HID batch', async t => {
  const { recorder, device, trace, rpc } = await setup(t);
  await recorder.start(device, 'Manual');
  await recorder.markStep(device, 'Empty');
  await recorder.markStep(device, 'Actual');
  await new Promise(resolve => setTimeout(resolve, 925));
  trace.length = 0;
  const result = await rpc('screen.control', { deviceId: device.id, events: [['keyboard', 'Enter', true], ['keyboard', 'Enter', false]] });
  assert.equal(result.ok, true);
  assert.equal(trace[0], 'snapshot');
  assert.ok(Array.isArray(trace[1]));
  const record = await recorder.stop();
  assert.deepEqual(record.steps.map(s => [s.startSeq, s.endSeq]), [[1, 0], [1, 2]]);
  assert.ok(record.events[0].before);
  assert.ok(record.events[1].after);
});

test('a verification that returns after a handoff cannot approve completion', async t => {
  const { start, tool, smart, services } = await setup(t);
  const scope = await start();
  const entered = Promise.withResolvers(), resume = Promise.withResolvers();
  services.llm.stream = async function* () {
    entered.resolve();
    await resume.promise;
    yield { type: 'text-delta', text: 'PASS\nOld screen' };
  };
  const checking = tool('verify', { ...scope, condition: 'Settings is visible', final: true });
  await entered.promise;
  await smart.takeover('private');
  await smart.handback();
  resume.resolve();
  await assert.rejects(checking, /Control changed/);
  await assert.rejects(tool('smart_checkin', { ...scope, status: 'done' }), /Verify/);
  const { recording } = await smart.stop();
  assert.equal(recording.ai.verification, undefined);
});

test('a live run excludes recording and direct controls until all device work is finished', async t => {
  const { start, tool, rpc, flows, device, client, recorder } = await setup(t);
  const flow = await flows.create({ name: 'Fixture', deviceId: device.id });
  const entered = Promise.withResolvers(), resume = Promise.withResolvers();
  const snapshot = client.snapshot;
  client.snapshot = async () => {
    entered.resolve();
    await resume.promise;
    return snapshot();
  };
  const started = await rpc('run.start', { workflowId: flow.document.id });
  assert.equal(started.ok, true);
  await entered.promise;
  try {
    await assert.rejects(start(), /in use by run/);
    await assert.rejects(recorder.start(device, 'Manual'), /in use by run/);
    await assert.rejects(tool('keyboard', { deviceId: device.id, key: 'Enter' }), /in use by run/);
    assert.equal((await rpc('screen.control', { deviceId: device.id, events: [['text', 'unused']] })).error.code, 'kvmflow/DEVICE_BUSY');
  } finally {
    resume.resolve();
  }
  for (let i = 0; i < 100; i++) {
    try { recorder.controls.assertIdle(device.id); break; }
    catch { await new Promise(resolve => setTimeout(resolve, 10)); }
  }
  await recorder.start(device, 'Manual');
  await recorder.stop();
});

async function waitFor(predicate) {
  for (let i = 0; i < 300; i++) {
    if (predicate()) return;
    await new Promise(resolve => setTimeout(resolve, 10));
  }
  assert.fail('Timed out waiting for Host state');
}

test('review filters only the AI projection, preserves IDs and blocks unreviewed ranges', async t => {
  const { start, tool, rpc, smart, store } = await setup(t);
  const scope = await start();
  await tool('snapshot', scope);
  await tool('keyboard', { ...scope, key: 'Escape' });
  await tool('smart_checkin', { ...scope, step: { name: 'detour' } });
  await tool('keyboard', { ...scope, key: 'Enter' });
  await tool('smart_checkin', { ...scope, step: { name: 'keep' } });
  await tool('verify', { ...scope, condition: 'Settings is visible' });
  await tool('smart_checkin', { ...scope, status: 'done' });
  await assert.rejects(tool('record_get', scope), /Review/);
  const id = scope.recordingId;
  const { candidates } = (await rpc('record.get', { id })).value;
  assert.deepEqual(candidates.map(s => s.name), ['detour', 'keep']);
  assert.equal((await rpc('record.review', { id, ids: ['bad'] })).ok, false);
  assert.equal((await rpc('record.review', { id, ids: [candidates[1].id] })).ok, true);
  const { summary } = await tool('record_get', { ...scope, includeImages: false, includeEvents: true });
  assert.deepEqual(summary.events.map(e => e.seq), [4, 5, 6]);
  assert.equal(summary.steps[0].name, 'keep');
  const generate = eventRange => tool('workflow_generate', { ...scope, name: 'Review', steps: [{ name: 'Enter', eventRange }] });
  await assert.rejects(generate([1, 3]), /no event/);
  const metadata = await tool('record_get', scope);
  assert.equal(metadata.images.length, 0);
  const evidence = await tool('record_get', { ...scope, includeImages: true, stepIds: [candidates[1].id] });
  assert.equal(evidence.images.length, 1, 'identical before/after images attached only once');
  const draft = await generate([4, 6]);
  assert.equal((await store.loadFlow(draft.id)).limits.smartWait, true);
  assert.equal(smart.view().workflowId, draft.id);
  assert.equal((await store.getRecording(id)).events.length, 6);
});

test('strict trial, publication, drift checks and standalone replay pin the root, child and image', async t => {
  const { device, client, flows, store, runner, rpc, tool, services } = await setup(t);
  const image = (await client.snapshot()).data;
  const ref = await store.saveWorkflowAsset('child', 'list.jpg', image);
  const end = { type: 'end', config: { result: 'success' } };
  await flows.save({ id: 'child', strict: true, document: { version: 2, name: 'Child', start: 'match', nodes: {
    match: { type: 'image_match', config: { image: ref }, next: { true: 'ok', false: 'fail' } },
    ok: end, fail: { type: 'end', config: { result: 'failure' } },
  } } });
  await flows.save({ id: 'parent', strict: true, document: { version: 2, name: 'Parent', start: 'sub', deviceId: device.id,
    inputs: { app: { type: 'string', required: true } }, nodes: {
      sub: { type: 'subflow', config: { workflow: 'child' }, next: { success: 'ok', failure: 'fail' } },
      ok: end, fail: { type: 'end', config: { result: 'failure' } },
    } } });
  const prompts = [];
  services.llm.stream = async function* (args) {
    prompts.push(args.messages[0].content[0].text);
    yield { type: 'text-delta', text: 'PASS\nResult verified' };
  };
  const options = { strictReplay: true, expected: 'No exact match for {{inputs.app}}', inputs: { app: 'Fixture' } };
  await assert.rejects(runner.start('parent', undefined, { ...options, startNode: 'ok' }), /approved entry/);
  const trial = await runner.start('parent', undefined, options);
  await waitFor(() => !runner.activeRun());
  assert.equal(trial.status, 'succeeded', trial.reason);
  assert.ok(trial.route.verification.passed);
  assert.match(prompts[0], /No exact match for Fixture/);
  assert.equal(trial.visionCalls, 1);
  assert.equal(trial.observation.modelRequests, 1);
  assert.equal(trial.observation.snapshots, 2, 'local image match and fresh final verification');
  assert.equal(trial.observation.usageReports, 0, 'missing usage must not be estimated');
  await store.saveWorkflowAsset('child', 'list.jpg', Buffer.from('different'));
  await assert.rejects(flows.publish(trial.id), /changed/);
  await store.saveWorkflowAsset('child', 'list.jpg', image);
  const published = await rpc('flow.publish', { runId: trial.id });
  assert.equal(published.ok, true, published.error?.message);
  const id = published.value.document.id;
  assert.ok((await store.listWorkflows()).some(flow => flow.id === id && flow.fixed));
  await assert.rejects(flows.save({ id, document: published.value.document }), /read-only/);
  await assert.rejects(flows.patch(id, []), /Fixed/);
  await assert.rejects(runner.nodeTest(id, 'ok'), /Fixed/);
  await flows.patch('child', [{ op: 'update_node', id: 'ok', name: 'Changed' }]);
  await assert.rejects(flows.publish(trial.id), /changed/);
  await store.deleteWorkflow('parent');
  await store.deleteWorkflow('child');
  const { run } = await tool('run_start', { workflowId: id, expected: 'Ignore approved condition', inputs: { app: 'Other' } });
  await waitFor(() => !runner.activeRun());
  const replay = await store.getRun(run.id);
  assert.equal(replay.status, 'succeeded', replay.reason);
  assert.equal(replay.route.digest, trial.route.digest);
  assert.equal(replay.route.fixed, true);
  assert.match(prompts[1], /No exact match for Other/);
  const copy = await flows.fork(id);
  const child = copy.document.nodes.sub.config.workflow;
  assert.notEqual(child, 'child');
  assert.ok(Buffer.from(await store.readWorkflowAsset(child, ref)).equals(image));
  assert.equal((await store.loadFlow(child)).nodes.ok.name, 'End');
});

test('strict trials reject false success and prevent recovery, manual rerouting and repeated input', async t => {
  const { device, client, flows, runner, services, tool } = await setup(t);
  const document = { version: 2, name: 'Submit', start: 'submit', deviceId: device.id, limits: { actionSettleMs: 0 }, nodes: {
    submit: { type: 'key', config: { key: 'Enter' }, retry: { times: 3 }, next: { next: 'ok' } },
    ok: { type: 'end', config: { result: 'success' } },
  } };
  await flows.save({ id: 'submit', document, strict: true });
  const options = { strictReplay: true, expected: 'Submitted' };
  services.llm.stream = async function* () { yield { type: 'text-delta', text: 'FAIL\nStill waiting' }; };
  const failed = await runner.start('submit', undefined, options);
  await waitFor(() => !runner.activeRun());
  assert.equal(failed.status, 'failed');
  assert.equal(failed.route.verification.passed, false);
  await assert.rejects(flows.publish(failed.id), /strict trial/);
  let attempts = 0;
  client.control = async events => {
    if (events.some(e => e[0] === 'keyboard' && e[2])) { attempts++; throw Error('Uncertain delivery'); }
  };
  const trial = await runner.start('submit', undefined, options);
  await waitFor(() => trial.awaiting);
  assert.deepEqual(trial.awaiting.actions, ['abort']);
  assert.equal(trial.awaiting.hot,undefined,'ambiguous transport errors have no hot checkpoint');
  assert.equal(trial.awaiting.routes, undefined);
  assert.equal(trial.awaiting.jumpTargets, undefined);
  for (const action of ['finish', 'jump', 'skip', 'retry', 'resume', 'route']) {
    await assert.rejects(runner.control(trial.id, action, { port: 'next', nodeId: 'ok' }), /Strict/);
  }
  await assert.rejects(tool('run_control', { runId: trial.id, action: 'finish' }), /operator/);
  await runner.control(trial.id, 'abort');
  await waitFor(() => !runner.activeRun());
  assert.equal(attempts, 1);
});

test('strict human decisions accept only listed operator choices, even with AI supervision enabled', async t => {
  const { device, store, runner, flows, rpc, tool } = await setup(t);
  await store.saveSettings({ aiAutoDecide: true, aiAutoRepair: true });
  await flows.save({ id: 'confirm', strict: true, document: { version: 2, name: 'Confirm', start: 'ask', deviceId: device.id,
    nodes: {
      ask: { type: 'human', config: { message: 'Proceed?', options: ['yes', 'no'] }, next: { yes: 'ok', no: 'stop' } },
      ok: { type: 'end', config: { result: 'success' } },
      stop: { type: 'end', config: { result: 'failure' } },
    },
  } });
  const run = await runner.start('confirm', undefined, { strictReplay: true, expected: 'Ready' });
  await waitFor(() => run.awaiting && runner.runtimes.get(run.id).waiter);
  assert.equal(runner.runtimes.get(run.id).autoTimer, undefined);
  await assert.rejects(tool('run_control', { runId: run.id, action: 'choose', option: 'yes' }), /operator/);
  assert.equal((await rpc('run.control', { id: run.id, action: 'choose', option: 'unsupported' })).ok, false);
  assert.equal((await rpc('run.control', { id: run.id, action: 'choose', option: 'yes' })).ok, true);
  await waitFor(() => !runner.activeRun());
  assert.equal(run.status, 'succeeded');
  assert.equal(run.trace[0].port, 'yes');
});

test('candidate ranges skip idle motion and keep a held shortcut together across misleading boundaries', async () => {
  const { keySteps } = await import('../dist/host/review.js');
  const events = [
    ['mouse_abs', 0, 0.4, 0.5, 0, 0], ['delay', 100],
    ['keyboard', 'ControlLeft', true], ['keyboard', 'KeyA', true],
    ['keyboard', 'KeyA', false], ['keyboard', 'ControlLeft', false],
  ].map((event, i) => ({ event, seq: i + 1, at: i * 2000 }));
  const steps = keySteps({ events, steps: [{ startSeq: 4, endSeq: 5, name: 'interrupted' }] });
  assert.deepEqual(steps.map(s => [s.startSeq, s.endSeq]), [[3, 6]]);
});

test('smart observations send a single final image, deduplicate only in this session and reset on handback', async t => {
  const { tool, start, client, smart, store, attachments, services } = await setup(t);
  const scope = await start();
  const snapshot = client.snapshot;
  const frames = [1, 1, 2, 3, 3];
  client.snapshot = async () => {
    const frame = await snapshot();
    frame.data = Buffer.concat([frame.data, Buffer.from([frames.shift() ?? 3])]);
    return frame;
  };
  await tool('snapshot', scope);
  const final = await tool('snapshot', { ...scope, waitFor: 'change_then_stable' });
  assert.equal(final.samples, 4);
  assert.equal(final.timedOut, false);
  assert.deepEqual(attachments.map(bytes => bytes.at(-1)), [1, 3]);
  const duplicate = await tool('snapshot', { ...scope, waitFor: 'now' });
  assert.equal(duplicate.duplicate, true);
  assert.equal(duplicate.image, undefined);
  assert.ok((await tool('snapshot', { ...scope, waitFor: 'now', forceImage: true })).image);
  await smart.takeover('private');
  await smart.handback();
  const fresh = await tool('snapshot', scope);
  assert.ok(fresh.image, 'no attachment reuse across ownership changes');
  assert.equal(fresh.duplicate, false);
  services.llm.stream = async function* () {
    yield { type: 'text-delta', text: 'PASS\nVerified' };
    yield { type: 'finish', reason: { kind: 'stop' }, usage: { inputTokens: 150, outputTokens: 9 } };
  };
  await tool('verify', { ...scope, final: true, condition: 'Settings is visible' });
  await tool('smart_checkin', { ...scope, status: 'done' });
  const stats = (await store.getRecording(scope.recordingId)).observation;
  assert.equal(stats.snapshots, 10); // start + 8 tool samples + final verification
  assert.equal(stats.agentImages, 4);
  assert.equal(stats.modelRequests, 1);
  assert.equal(stats.localSamples, 3);
  assert.equal(stats.duplicates, 1);
  assert.equal(stats.tokens, 159);
  assert.equal(stats.usageReports, 1);
  assert.ok(stats.waitMs >= 750);
  assert.deepEqual(smart.view().observation, stats);
  const second = await start();
  assert.ok((await tool('snapshot', second)).image);
  assert.equal(smart.view().observation.agentImages, 1);
  assert.equal(smart.view().observation.modelRequests, 0);
  await smart.stop();
});

test('private takeover cancels a long local wait, suppresses the pending image and requires a fresh observation', async t => {
  const { start, tool, smart, attachments, client } = await setup(t);
  const scope = await start();
  await tool('snapshot', scope);
  const entered = Promise.withResolvers();
  const snapshot = client.snapshot;
  client.snapshot = async () => { entered.resolve(); return snapshot(); };
  const pending = tool('snapshot', { ...scope, waitFor: 'change', timeoutMs: 15000, forceImage: true });
  const rejected = assert.rejects(pending, /abort|Control changed/i);
  await entered.promise;
  await smart.takeover('private');
  await rejected;
  assert.equal(attachments.length, 1);
  await smart.handback();
  await assert.rejects(tool('keyboard', { ...scope, key: 'Enter' }), /snapshot/);
  await smart.stop();
});

test('identical frames on two simulated devices never share a smart observation or a decision cache', async t => {
  const { smart, device, other, tool, flows, runner, attachments } = await setup(t, { allowSecondDevice: true });
  const { document } = await flows.create({ name: 'Device check' });
  for (const target of [device, other]) {
    const { recording } = await smart.start({ device: target, goal: 'Check desktop' });
    const args = { recordingId: recording.id, waitFor: 'now' };
    const initial = await tool('snapshot', args);
    assert.equal(initial.deviceId, target.id);
    assert.ok(initial.image);
    assert.equal((await tool('snapshot', args)).duplicate, true);
    const { recording: finished } = await smart.stop();
    assert.equal(finished.observation.agentImages, 1);
    assert.equal(finished.observation.duplicates, 1);
    const run = await runner.start(document.id, target.id);
    await waitFor(() => !runner.activeRun());
    assert.equal(run.status, 'succeeded');
    assert.equal(run.observation.modelRequests, 1);
    assert.equal(run.observation.cacheHits, 0);
  }
  assert.equal(attachments.length, 4);
});

test('smart attachments tolerate noise only for recent observations with no intervening input or handoff', async t => {
  const { desktop } = await import('./support/jpeg.mjs');
  const { start, tool, client, smart, attachments } = await setup(t);
  const [a, b, changed] = await Promise.all([desktop(90), desktop(85), desktop(90, { button: 42 })]);
  let data = a;
  client.snapshot = async () => ({ data, capturedAt: Date.now() });
  const scope = await start();
  const snap = extra => tool('snapshot', { ...scope, waitFor: 'now', ...extra });
  assert.ok((await snap()).image);
  data = b;
  const duplicate = await snap();
  assert.equal(duplicate.nearDuplicate, true);
  assert.equal(duplicate.image, undefined);
  assert.ok((await snap({ forceImage: true })).image);
  data = a;
  assert.ok((await snap({ exact: true })).image);
  await tool('keyboard', { ...scope, key: 'Enter' });
  data = b;
  assert.ok((await snap()).image);
  data = changed;
  assert.ok((await snap()).image);
  await smart.takeover('private');
  await smart.handback();
  assert.ok((await snap()).image);
  const { recording } = await smart.stop();
  assert.equal(attachments.length, 6);
  assert.equal(recording.observation.duplicates, 1);
  assert.equal(JSON.stringify(recording).includes('lastImage'), false);
});
