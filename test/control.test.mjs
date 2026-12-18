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

test('smart clicks ground and inspect one point, observe again, then generate a semantic step from the reviewed recording', async t => {
  const { start, tool, rpc, client, trace, services, store } = await setup(t);
  const { desktop } = await import('./support/jpeg.mjs');
  const data = await desktop(87, { width: 1024, height: 768 });
  client.snapshot = async () => ({ data, capturedAt: Date.now() });
  const replies = [
    { status: 'unique', x: .93, y: .41, reason: 'single match' },
    { confirmed: true, reason: 'marked button on Demo row' },
  ];
  services.llm.stream = async function* () { yield { type: 'text-delta', text: JSON.stringify(replies.shift()) }; };
  const scope = await start();
  const intent = { target: 'Details', context: 'Settings, Demo row' };
  const args = { ...scope, action: 'click', x: .2, y: .1 };
  await assert.rejects(tool('mouse', args), /target/);
  await assert.rejects(tool('mouse', { ...args, ...intent }), /snapshot/);
  assert.equal(replies.length, 2);
  await tool('snapshot', scope);
  for (const mode of ['mouse_abs', 'mouse_rel']) {
    await assert.rejects(tool('control', { ...scope, events: [[mode, 1, 0, 0, 0, 0]] }), /Raw button/);
  }
  await tool('mouse', { ...args, ...intent });
  assert.equal(replies.length, 0);
  assert.deepEqual(trace.filter(Array.isArray).flat().filter(e => e[0] === 'mouse_abs' && e[1] === 1), [['mouse_abs', 1, .93, .41, 0, 0]]);
  await assert.rejects(tool('keyboard', { ...scope, key: 'Enter' }), /snapshot/);
  assert.ok((await tool('snapshot', scope)).image, 'unchanged post-click image still reaches the agent');
  await tool('smart_checkin', { ...scope, step: { name: 'Open Demo' } });
  services.llm.stream = async function* () { yield { type: 'text-delta', text: 'PASS\nVerified' }; };
  await tool('verify', { ...scope, final: true, condition: 'Settings is visible' });
  await tool('smart_checkin', { ...scope, status: 'done' });
  const id = scope.recordingId;
  const { candidates } = (await rpc('record.get', { id })).value;
  assert.ok((await rpc('record.review', { id, ids: [candidates[0].id] })).ok);
  const compact = await tool('record_get', scope);
  assert.equal(compact.summary.events, undefined);
  assert.equal(compact.summary.steps[0].proposal.target, intent.target);
  const { summary } = await tool('record_get', { ...scope, includeEvents: true });
  assert.deepEqual(summary.events[0].clickTarget, intent);
  const generate = step => tool('workflow_generate', { ...scope, name: 'Details', steps: [step] });
  const verify = { mode: 'vision', prompt: 'Details page for Demo' };
  await assert.rejects(generate({ eventRange: [1, 3], verify }), /Split/);
  await assert.rejects(generate({ eventRange: [1, 5] }), /postcondition/);
  await assert.rejects(generate({ action: { type: 'click', x: .5, y: .1 }, verify }), /target/);
  const draft = await generate({ eventRange: [1, 5], verify });
  const doc = await store.loadFlow(draft.id);
  const node = doc.nodes[doc.start];
  assert.equal(node.type, 'click');
  assert.deepEqual(node.config, { ...intent, button: 'left', count: 1 });
  assert.equal(node.verify.prompt, verify.prompt);
});

test('contradictory or ambiguous visual matches never send clicks to the target', async t => {
  const { tool, device, services, trace } = await setup(t);
  for (const reply of [{ status: 'unique', enabled: false }, { status: 'ambiguous' }, { found: true }]) {
    services.llm.stream = async function* () {
      yield { type: 'text-delta', text: JSON.stringify({ ...reply, x: .1, y: .2 }) };
    };
    await assert.rejects(tool('mouse', { deviceId: device.id, action: 'click', target: 'Details' }), /Ambiguous/);
  }
  assert.deepEqual(trace.filter(Array.isArray), []);
});

test('legacy clicks require an operator even outside strict mode and cannot be approved via an agent tool', async t => {
  const { device, store, runner, flows, rpc, tool, trace } = await setup(t);
  await store.saveSettings({ aiAutoDecide: true, aiAutoRepair: true });
  await flows.save({ id: 'legacy', strict: true, document: { version: 2, name: 'Legacy', start: 'old', deviceId: device.id,
    nodes: {
      old: { type: 'click', config: { x: .4, y: .2 }, next: { next: 'ok' } },
      ok: { type: 'end', config: { result: 'success' } },
    },
  } });
  const run = await runner.start('legacy', device.id);
  await waitFor(() => run.awaiting && runner.runtimes.get(run.id).waiter);
  assert.ok(run.awaiting.operatorOnly);
  assert.ok(run.awaiting.evidence);
  assert.equal(runner.runtimes.get(run.id).autoTimer, undefined);
  assert.equal(run.awaiting.jumpTargets, undefined);
  const approve = { action: 'choose', option: 'confirmCoordinates' };
  await assert.rejects(tool('run_control', { runId: run.id, ...approve }), /operator/);
  assert.equal((await rpc('run.control', { id: run.id, action: 'retry' })).ok, false);
  assert.deepEqual(trace.filter(Array.isArray), []);
  assert.equal((await rpc('run.control', { id: run.id, ...approve })).ok, true);
  await waitFor(() => !runner.activeRun());
  assert.equal(run.status, 'succeeded');
  assert.deepEqual(trace.filter(Array.isArray).flat().filter(e => e[0] === 'mouse_abs' && e[1] === 1), [['mouse_abs', 1, .4, .2, 0, 0]]);
});

test('operator takeover during point inspection discards the in-flight click and requires a new observation', async t => {
  const { start, tool, client, trace, smart, services } = await setup(t);
  const { desktop } = await import('./support/jpeg.mjs');
  const data = await desktop(90);
  client.snapshot = async () => ({ data, capturedAt: Date.now() });
  const scope = await start();
  await tool('snapshot', scope);
  const inspecting = Promise.withResolvers();
  const complete = Promise.withResolvers();
  let count = 0;
  services.llm.stream = async function* () {
    if (++count === 1) {
      yield { type: 'text-delta', text: '{"status":"unique","x":0.8,"y":0.4,"reason":"one row"}' };
    } else {
      inspecting.resolve();
      await complete.promise;
      yield { type: 'text-delta', text: '{"confirmed":true,"reason":"correct row"}' };
    }
  };
  const click = tool('mouse', { ...scope, target: 'Details', context: 'Demo row' });
  await inspecting.promise;
  await smart.takeover();
  complete.resolve();
  await assert.rejects(click, /Control changed|abort/i);
  await smart.handback();
  await assert.rejects(tool('mouse', { ...scope, target: 'Details' }), /snapshot/);
  assert.deepEqual(trace.filter(Array.isArray), []);
  assert.equal((await smart.stop()).recording.events.length, 0);
});

test('single-node tests persist terminal results for a rejected target, an error port and a verified click', async t => {
  const { device, runner, store, flows, client, services, trace } = await setup(t);
  const { desktop } = await import('./support/jpeg.mjs');
  const data = await desktop(87);
  client.snapshot = async () => ({ data, capturedAt: Date.now() });
  const verify = { mode: 'vision', prompt: 'Demo details visible', settleMs: 0 };
  const action = { type: 'click', config: { target: 'Details', context: 'Demo row' }, verify };
  await flows.save({ id: 'try-click', strict: true, document: { version: 2, name: 'Probe click', start: 'open', deviceId: device.id,
    limits: { actionSettleMs: 0 },
    nodes: {
      open: { ...action, next: { next: 'ok' } },
      withError: { ...action, next: { next: 'ok', error: 'failed' } },
      ok: { type: 'end', config: { result: 'success' } },
      failed: { type: 'end', config: { result: 'failure' } },
    },
  } });
  const replies = ['{"status":"ambiguous"}', '{"status":"blocked"}', '{"status":"unique","x":0.7,"y":0.2}', '{"confirmed":true}', 'PASS\nDemo details visible'];
  services.llm.stream = async function* () { yield { type: 'text-delta', text: replies.shift() }; };
  await assert.rejects(runner.nodeTest('try-click', 'open'), /Ambiguous/);
  assert.equal((await runner.nodeTest('try-click', 'withError')).port, 'error');
  assert.equal((await runner.nodeTest('try-click', 'open')).port, 'next');
  assert.deepEqual((await store.listRuns()).map(r => r.status).sort(), ['failed', 'failed', 'succeeded']);
  assert.equal(trace.filter(Array.isArray).flat().filter(e => e[0] === 'mouse_abs' && e[1] > 0).length, 1);
});

test('one reviewed navigation and search step becomes an editable v2 task with a variable and replays on a fresh device session', async t => {
  const { start, tool, client, services, store, rpc, runner, trace, device } = await setup(t);
  const { desktop } = await import('./support/jpeg.mjs');
  const data = await desktop(90);
  client.snapshot = async () => ({ data, capturedAt: Date.now() });
  const locate = JSON.stringify({ status: 'unique', x: .6, y: .5, simple: true, navigation: true, reason: 'single visible control' });
  const focus = JSON.stringify({ status: 'unique', x: .55, y: .4, focused: true, reason: 'caret visible' });
  const pass = 'PASS\nExpected result visible';
  const confirm = JSON.stringify({ confirmed:true, reason:'exact field under crosshair' });
  const replies = [locate, locate, pass, locate, locate, confirm, focus, pass, pass];
  services.llm.stream = async function* () { yield { type: 'text-delta', text: replies.shift() }; };
  const scope = await start();
  await tool('snapshot', scope);
  for (const target of ['Apps', 'Search']) {
    await tool('mouse', { ...scope, target, context: 'Settings', navigation: true });
    await tool('snapshot', { ...scope, waitFor: 'now' });
  }
  await tool('keyboard', { ...scope, keys: ['ControlLeft', 'KeyA'] });
  await tool('text', { ...scope, text: 'FirstDeviceFixture' });
  await tool('smart_checkin', { ...scope, step: { name: 'Search the app list', description: 'App list populated' } });
  await tool('verify', { ...scope, final: true, condition: 'Settings is visible' });
  await tool('smart_checkin', { ...scope, status: 'done' });
  const id = scope.recordingId;
  const { candidates } = (await rpc('record.get', { id })).value;
  assert.equal(candidates.length, 1);
  const stepId = candidates[0].id;
  assert.ok((await rpc('record.review', { id, ids: [stepId] })).ok);
  const compact = await tool('record_get', scope);
  const detail = await tool('record_get', { ...scope, includeEvents: true });
  assert.equal(compact.summary.events, undefined);
  assert.ok(!JSON.stringify(compact).includes('FirstDeviceFixture'));
  assert.ok(JSON.stringify(compact.summary).length < JSON.stringify(detail.summary).length);
  assert.equal(compact.summary.steps[0].proposal.type, 'task');
  const generate = stepId => tool('workflow_generate', { ...scope, name: 'Find apps', steps: [
    { stepId, verify: { mode: 'vision', prompt: 'Results for {{inputs.value16}}', settleMs: 0 } },
  ] });
  await assert.rejects(generate('unreviewed'), /proposal/);
  const draft = await generate(stepId);
  const doc = await store.loadFlow(draft.id);
  assert.equal(doc.nodes[doc.start].type, 'task');
  assert.equal(doc.nodes[doc.start].config.actions[1].selectAll, 'ctrl');
  assert.equal(doc.inputs.value16.required, true);
  assert.ok(!JSON.stringify(doc).includes('FirstDeviceFixture'));
  trace.length = 0;
  const run = await runner.start(draft.id, device.id, { inputs: { value16: 'SecondDeviceFixture' }, strictReplay: true, expected: 'Settings visible' });
  await waitFor(() => !runner.activeRun());
  assert.equal(run.status, 'succeeded', run.reason);
  assert.equal(run.route.verification.passed, true);
  assert.equal(replies.length, 0);
  assert.deepEqual(trace.filter(Array.isArray).flat().filter(e => e[0] === 'text'), [['text', 'SecondDeviceFixture']]);
  assert.equal((await store.getRecording(id)).events.length, 16);
});

test('smart session waits for first agent call and verification inherits settings before DSH', async t => {
  const { start, smart, store, services, tool } = await setup(t);
  const scope = await start();
  assert.equal(smart.view().waitingForAgent, true);
  await tool('snapshot',scope);
  assert.equal(smart.view().waitingForAgent, false);
  const calls=[];
  services.llm.stream=async function* ({provider,model}) {
    calls.push([provider,model]);
    yield {type:'text-delta',text:'PASS\nvisible'};
  };
  await store.saveSettings({ defaultModel: { provider:'plugin', model:'vision' } });
  await tool('verify',{...scope,condition:'Visible'});
  await store.saveSettings({ defaultModel: null });
  await tool('verify',{...scope,condition:'Visible'});
  assert.deepEqual(calls,[['plugin','vision'],['mock','mock']]);
  await smart.stop();
});

test('panel runs without a chat, verifies independently, then drafts and replays only reviewed actions', async t => {
  const { device, services, smart, rpc, store, runner, trace } = await setup(t);
  const replies = [
    {action:'key',keys:['MetaLeft','KeyI'],name:'Open settings',expect:'Windows Settings is open'},
    {action:'done'}, 'PASS\nSettings is visible', 'PASS\nSettings is open', 'PASS\nFinal evidence',
  ];
  const models = [];
  services.llm.stream = async function* (args) {
    models.push(args.model);
    const reply = replies.shift();
    yield {type:'text-delta',text:typeof reply === 'string' ? reply : JSON.stringify(reply)};
  };
  await store.saveSettings({defaultModel:{provider:'test',model:'panel-vision'}});
  const started = await rpc('smart.start',{mode:'panel',deviceId:device.id,name:'Demo',goal:'Open settings',expected:'Settings is visible'});
  assert.ok(started.ok);
  assert.equal(started.value.prompt, undefined);
  const id = started.value.recording.id;
  assert.throws(()=>smart.agent({recordingId:id},'other'), /Wrong session/);
  await waitFor(()=>smart.view().status==='completed');
  assert.equal((await rpc('record.draft',{id})).ok,false);
  const { candidates } = (await rpc('record.get',{id})).value;
  assert.equal(candidates.length,1);
  await rpc('record.review',{id,ids:[candidates[0].id]});
  const draft = await rpc('record.draft',{id});
  assert.ok(draft.ok,JSON.stringify(draft.error));
  const doc = await store.loadFlow(draft.value.id);
  assert.equal(doc.visionModel,undefined);
  assert.equal(doc.nodes[doc.start].type,'shortcut');
  assert.equal(smart.view().workflowId,doc.id);
  const result = await runner.start(doc.id,device.id,{strictReplay:true,expected:'Settings is visible'});
  await waitFor(()=>!runner.activeRun());
  assert.equal(result.status,'succeeded');
  assert.equal(models.length,5);
  assert.ok(models.every(m=>m==='panel-vision'));
  assert.equal(trace.filter(Array.isArray).flat().filter(e=>e[1]==='KeyI'&&e[2]).length,2);
});

test('panel blocks on invalid output, resumes on guidance and ignores late input after stop', async t => {
  const {device, services, smart, rpc, trace} = await setup(t);
  const entered=Promise.withResolvers(), release=Promise.withResolvers();
  let calls=0;
  services.llm.stream=async function* (req) {
    if (++calls===1) {yield {type:'text-delta',text:'{"action":"control"}'};return;}
    entered.resolve(req.messages[0].content[0].text);
    await release.promise;
    yield {type:'text-delta', text:'{"action":"key","key":"Enter","name":"Open","expect":"Ready"}'};
  };
  const result=await rpc('smart.start',{deviceId:device.id,mode:'panel',goal:'check'});
  const recordingId=result.value.recording.id;
  await waitFor(()=>smart.view().status==='blocked');
  await rpc('smart.guidance',{recordingId,text:'check only'});
  assert.match(await entered.promise,/check only/);
  await smart.stop();
  release.resolve();
  await new Promise(r=>setTimeout(r,40));
  assert.equal(trace.filter(Array.isArray).length,0);
});

test('panel private takeover cancels a prediction and forces fresh observation before handback', async t => {
  const {device,smart,services,rpc,trace}=await setup(t);
  const entered=Promise.withResolvers(), release=Promise.withResolvers();
  let calls=0;
  services.llm.stream=async function* () {
    if (++calls===1) {
      entered.resolve();
      await release.promise;
      yield {type:'text-delta',text:'{"action":"key","key":"Enter","name":"Stale","expect":"Sent"}'};
    } else yield {type:'text-delta',text:'{"action":"blocked","reason":"Fresh screen checked"}'};
  };
  await rpc('smart.start',{deviceId:device.id,mode:'panel',goal:'Check'});
  await entered.promise;
  await smart.takeover('private');
  release.resolve();
  await new Promise(r=>setTimeout(r,60));
  assert.equal(calls,1);
  assert.equal(smart.view().status,'human');
  await smart.handback();
  await waitFor(()=>smart.view().status==='blocked');
  assert.equal(calls,2);
  assert.equal(trace.filter(Array.isArray).length,0);
  await smart.stop();
});

test('panel does not submit text when the independently checked input differs', async t => {
  const {device,smart,services,rpc,trace}=await setup(t);
  const replies=[
    '{"action":"text","text":"demo","name":"Type","expect":"demo visible"}',
    '{"action":"key","key":"Enter","name":"Submit","expect":"page visible"}',
    'FAIL\nComposition still active',
    '{"action":"key","key":"Enter","name":"Submit again","expect":"page visible"}',
    'FAIL\nComposition still active',
  ];
  services.llm.stream=async function* () {yield {type:'text-delta',text:replies.shift()};};
  await rpc('smart.start',{deviceId:device.id,mode:'panel',goal:'Enter demo'});
  await waitFor(()=>smart.view().status==='blocked');
  assert.match(smart.view().blockedReason,/Enter withheld/);
  assert.deepEqual(trace.filter(Array.isArray),[[['text','demo']]]);
  await smart.stop();
});

test('in-panel manual draft describes one reviewed click from its before frame and sends no input', async t => {
  const {device,client,services,recorder,smart,rpc,trace,store}=await setup(t);
  const {desktop}=await import('./support/jpeg.mjs');
  const data=await desktop(85);
  client.snapshot=async()=>({data,capturedAt:Date.now()});
  const rec=await recorder.start(device,'Manual');
  await recorder.markStep(device,'Open','Page visible');
  await smart.humanInput(device,[['mouse_abs',0,.4,.6,0,0],['mouse_abs',1,.4,.6,0,0],['mouse_abs',0,.4,.6,0,0]]);
  await recorder.stop();
  const previous=trace.length;
  services.llm.stream=async function* () {yield {type:'text-delta',text:'{"target":"Details","context":"Demo row"}'};};
  const id=rec.id;
  const {candidates}= (await rpc('record.get',{id})).value;
  await rpc('record.review',{id,ids:[candidates[0].id]});
  const draft=await rpc('record.draft',{id});
  assert.ok(draft.ok, JSON.stringify(draft.error));
  assert.ok(draft.value.id, JSON.stringify(draft.value));
  const doc=await store.loadFlow(draft.value.id);
  const first=doc.nodes[doc.start];
  assert.equal(first.type,'click');
  assert.equal(first.config.target,'Details');
  assert.equal(first.config.x,undefined);
  assert.equal(trace.length,previous);
});

const more = { action:'click', target:'More', context:'Example row', surface:'page', navigation:true,
  name:'Expand options', expect:'Actions menu', candidate:{status:'unique',x:.83,y:.33} };
const menu = { action:'click', target:'Remove', context:'Example options', surface:'menu', outcome:'met',
  observed:'Menu for Example is open', expect:'Confirmation dialog' };
const modal = { action:'click', target:'Remove', context:'Example confirmation', surface:'dialog', outcome:'met',
  observed:'Dialog now in front of the menu', expect:'Complete' };
const confirm = { confirmed:true, reason:'on the requested control' };
const located = {status:'unique',x:.75,y:.4,reason:'only one menu entry'};

async function panelFixture(t, script, opts={}) {
  const env=await setup(t);
  if (opts.settings) await env.store.saveSettings(opts.settings);
  const { client, device, services, rpc, smart }=env;
  if (opts.native) Object.assign(services,opts.native.services);
  const {desktop}=await import('./support/jpeg.mjs');
  const images=await Promise.all([0,35,70,105].map(button=>desktop(87,{button})));
  let screen=0;
  const plans=[], phases=[], prompts=[], tools=[];
  let snapshotFailures=opts.snapshotFailures??0;
  client.snapshot=async()=>{ if(snapshotFailures>0){snapshotFailures--;throw new Error('temporary transport reset');} return {data:images[screen],capturedAt:Date.now()}; };
  const send=client.control;
  client.control=async(events,check)=>{
    await send(events,check);
    if (!opts.frozen) screen=Math.min(screen+1,images.length-1);
    if(opts.disconnect) throw new Error('transport disconnected');
  };
  services.llm.stream=async function* (args) {
    const prompt=args.messages[0].content[0].text;
    prompts.push(prompt);
    tools.push(args.tools);
    phases.push(smart.view().panelPhase);
    if(prompt.startsWith('Drive a real computer')) plans.push(JSON.parse(prompt.split('\n').at(-1)));
    const reply=script.shift();
    if(reply===undefined) throw new Error('unexpected call');
    if(reply instanceof Error) throw reply;
    if(Array.isArray(reply)) { yield* reply; return; }
    yield {type:'text-delta',text: typeof reply==='string'?reply:JSON.stringify(reply)};
  };
  const start=await rpc('smart.start',{mode:'panel',deviceId:device.id,goal:opts.goal??'Remove Example',expected:opts.expected??'Finished',
    ...(opts.autoArrange?{autoArrange:true}:{}),
    ...(opts.planner?{planner:opts.planner}:{}),
    ...(opts.limit!==undefined?{maxInputs:opts.limit}:{})});
  assert.ok(start.ok,JSON.stringify(start.error));
  const until=async status=>{
    for(let i=0;i<600;i++){
      if(smart.view().status===status)return;
      await new Promise(r=>setTimeout(r,15));
    }
    assert.fail(JSON.stringify({phase:smart.view().panelPhase,status:smart.view().status,reason:smart.view().blockedReason}));
  };
  return {...env,plans,phases,prompts,tools,until,stepsLeft:()=>script.length,id:start.value.recording.id};
}

function nativeDecision(plan, index=1) {
  const call={type:'tool-call',id:'proposal-'+index,name:'next_action',arguments:JSON.stringify(plan)};
  return [
    {type:'block-start',index,blockType:'tool-call'},
    {type:'tool-call-delta',index,id:call.id,name:call.name,argumentsDelta:call.arguments},
    {type:'block-end',index,block:call},
    {type:'finish',reason:{kind:'tool-calls'}},
  ];
}

test('native DSH planning takes two verified clicks to the trial boundary with no hint or separate global locator',async t=>{
  const first=[{type:'text-delta',text:'Inspecting the requested row.'},...nativeDecision({...more,navigation:false})];
  const second=nativeDecision({...menu,candidate:located});
  const f=await panelFixture(t,[first,confirm,second,confirm,'PASS\nReached the requested dialog'],{limit:2});
  await f.until('completed');
  assert.deepEqual(f.phases,['plan','confirm','plan','confirm','verify']);
  assert.deepEqual(f.tools.map(x=>x?.map(t=>t.name)),[['next_action'],['confirm_point'],['next_action'],['confirm_point'],['verify_screen']]);
  assert.equal(f.plans[1].lastDispatched.target,more.target);
  assert.equal(f.plans[1].lastDispatched.navigation,false);
  assert.equal(f.plans[1].frameChangedSinceInput,true);
  assert.deepEqual(f.trace.filter(Array.isArray).map(batch=>batch[0][2]),[.83,.75]);
  assert.equal(f.smart.view().observation.modelRequests,5);
  assert.equal(f.stepsLeft(),0);
});

test('the planner cannot skip verification of a confirmation or authorize a click on a disabled element',async()=>{
  const {inputPlan}=await import('../dist/host/panel-plan.js');
  assert.equal(inputPlan({...modal,navigation:true,candidate:located},[]).candidate,undefined);
  assert.equal(inputPlan({...more,commit:true},[]).candidate,undefined);
  assert.equal(inputPlan({...more,disabled:true},[]),undefined);
  assert.equal(inputPlan({...more,ambiguous:true},[]),undefined);
  assert.equal(inputPlan({action:'key',key:'x'},[]),undefined);
});

test('authentication errors are reported as provider problems, not retried as bad decisions',async t=>{
  const f=await panelFixture(t,[[{type:'finish',reason:{kind:'error',failure:{code:'AUTH',message:'internal details'}}}]]);
  await f.until('blocked');
  assert.match(f.smart.view().blockedReason,/认证失败/);
  assert.doesNotMatch(f.smart.view().blockedReason,/internal details/);
  assert.equal(f.prompts.length,1);
  assert.equal(f.trace.filter(Array.isArray).length,0);
});

test('a text-only DSH provider falls back once and accepts a nested action without user format guidance',async t=>{
  const {action,...args}=more;
  const f=await panelFixture(t,[new Error('Unsupported tools'),{action:{type:action,args}},confirm,{type:'done'},'PASS\nVerified']);
  await f.until('completed');
  assert.ok(f.tools[0]?.some(t=>t.name==='next_action'));
  assert.ok(f.tools.slice(1).every(t=>t===undefined || t.every(entry=>['confirm_point','verify_screen'].includes(entry.name))));
  assert.match(f.prompts[1],/"action":"click"/);
  assert.equal(f.trace.filter(Array.isArray).length,1);
});

test('a partial or batched proposal can never issue an input, even with other JSON in the response',async t=>{
  const good=nativeDecision(more);
  const bad=[
    [...good.slice(0,-1),...nativeDecision(menu,2)],
    [...good.slice(0,2),{type:'text-delta',text:JSON.stringify(more)},good.at(-1)],
    [...good.slice(0,-1),{type:'finish',reason:{kind:'max-tokens'}}],
  ];
  for (const chunks of bad) {
    const f=await panelFixture(t,[chunks,JSON.stringify(more)+'\n'+JSON.stringify(menu)]);
    await f.until('blocked');
    assert.equal(f.trace.filter(Array.isArray).length,0);
    assert.equal(f.stepsLeft(),0);
  }
});

test('panel proceeds from a one-off hint to the opened menu, then a distinct same-label dialog, without a second trigger',async t=>{
  const f=await panelFixture(t,[{action:'blocked',reason:'Which item?'},more,confirm,more,menu,located,confirm,
    modal,located,confirm,{action:'done'},'PASS\nVerified']);
  await f.until('blocked');
  await f.smart.guidance('Open the three dots and continue');
  await f.until('completed');
  assert.equal(f.stepsLeft(),0);
  assert.deepEqual(f.plans[1].guidance,['Open the three dots and continue']);
  assert.deepEqual(f.plans[2].guidance,[]);
  assert.equal(f.plans[2].lastDispatched.target,'More');
  assert.match(f.plans[3].feedback,/not the trigger/);
  assert.equal(f.plans[4].history[0].observed,menu.observed);
  assert.equal(f.plans[4].lastDispatched.surface,'menu');
  assert.equal(f.plans[4].goal,'Remove Example');
  assert.deepEqual(f.trace.filter(Array.isArray).map(batch=>batch[0][2]),[.83,.75,.75]);
  assert.deepEqual(f.phases.slice(1,3),['plan','confirm']);
  assert.equal(f.phases.at(-1),'verify');
  assert.deepEqual((await f.store.getRecording(f.id)).steps.map(s=>s.name),['Expand options','Remove','Remove']);
});

test('a panel input cap counts dispatches, not planning, and rules out the final button even if verification fails',async t=>{
  const f=await panelFixture(t,['invalid',more,confirm,menu,located,confirm,'FAIL\nNo evidence',modal],{limit:2});
  await f.until('stopped');
  assert.equal(f.stepsLeft(),1);
  assert.equal(f.trace.filter(Array.isArray).length,2);
  assert.equal(f.phases.at(-1),'verify');
});

test('a changed action description does not authorize a second press on unchanged pixels',async t=>{
  const f=await panelFixture(t,[menu,located,confirm,modal,modal],{frozen:true});
  await f.until('blocked');
  assert.match(f.smart.view().blockedReason,/Repeated input/);
  assert.equal(f.trace.filter(Array.isArray).length,1);
});

test('a proven pre-dispatch miss can replan, ambiguous controls and uncertain delivery cannot',async t=>{
  const missing={status:'missing',reason:'not yet visible'};
  const f=await panelFixture(t,[menu,missing,missing,menu,{status:'ambiguous',reason:'two matches'}]);
  await f.until('blocked');
  assert.equal(f.trace.filter(Array.isArray).length,0);
  assert.match(f.smart.view().blockedReason,/No click sent/);
  assert.match(f.plans[1].feedback,/Target missing/);
  const other=await panelFixture(t,[more,confirm,menu],{disconnect:true});
  await other.until('blocked');
  assert.match(other.smart.view().blockedReason,/may have been delivered/);
  assert.equal(other.trace.filter(Array.isArray).length,1);
  assert.equal(other.stepsLeft(),1);
});

test('a scoped native recording agent only proposes, receives new screens, and steers past early termination',async t=>{
  const native=recordingAgent([more,null,{...menu,candidate:located},{action:'done'}]);
  const f=await panelFixture(t,[confirm,confirm,'PASS\nVerified'],{native});
  await f.until('completed');
  const {trace}=native;
  assert.deepEqual(trace.allow,[]);
  assert.equal(trace.section.complete,true);
  assert.equal(trace.scoped,true);
  assert.deepEqual(trace.scopes,Array(4).fill(['next_action']));
  assert.deepEqual(trace.guarded,[true,true,true]);
  assert.deepEqual(trace.screens,['image','image','image']);
  assert.equal(JSON.parse(trace.inputs[1]).lastDispatched.target,'More');
  assert.equal(trace.steered,1);
  assert.deepEqual(f.phases,['confirm','confirm','verify']);
  assert.equal(f.trace.filter(Array.isArray).length,2);
  assert.equal(f.smart.view().observation.nativeRequests,4);
  assert.equal(f.smart.view().observation.tokens,28);
  assert.equal(trace.disposed,1);
});

test('private takeover cancels a native agent, drops stale actions and starts a clean session',async t=>{
  const pending=Promise.withResolvers();
  const native=recordingAgent([pending.promise,{action:'done'}]);
  const f=await panelFixture(t,['PASS\nVerified'],{native});
  await waitFor(()=>native.trace.inputs.length===1);
  await f.smart.takeover('private');
  pending.resolve(more);
  assert.equal(native.trace.canceled,1);
  await f.smart.handback();
  await f.until('completed');
  assert.equal(native.trace.screens.length,2);
  assert.equal(f.smart.view().observation.plannerFallbacks,0);
  assert.equal(f.trace.filter(Array.isArray).length,0);
});

test('a native planner that returns an unusable proposal falls back to single-frame planning instead of blocking',async t=>{
  const native=recordingAgent([{}]);
  const f=await panelFixture(t,[{action:'done',outcome:'met',observed:'Desktop visible'},'PASS\nVerified'],{native});
  await f.until('completed');
  assert.equal(f.smart.view().observation.plannerFallbacks,1);
  assert.ok(native.trace.disposed>=1,'the failed native planner session is closed');
  assert.ok(f.prompts.some(p=>p.includes('Drive a real computer')),'the single-frame planner took over after the invalid native proposal');
  assert.equal(f.trace.filter(Array.isArray).length,0);
});

test('multiple native proposals are discarded before falling back to a new single-frame observation',async t=>{
  const native=recordingAgent([[more,menu]]);
  const f=await panelFixture(t,[{action:'done'},'PASS\nVerified'],{native});
  await f.until('completed');
  assert.equal(f.trace.filter(Array.isArray).length,0);
  assert.equal(f.smart.view().observation.plannerFallbacks,1);
  assert.equal(f.plans.length,1);
});

test('native mode and model preflight fail before opening the recording or touching the device',async t=>{
  const {rpc,services,device,smart,trace}=await setup(t);
  const request={deviceId:device.id,goal:'Example',mode:'panel'};
  assert.equal((await rpc('smart.start',{...request,planner:'native'})).ok,false);
  services.llm.resolveModelInfo=async()=>({inputModalities:['text']});
  const result=await rpc('smart.start',request);
  assert.equal(result.ok,false);
  assert.equal(smart.view(),undefined);
  assert.equal(trace.length,0);
});

test('a panel draft uses the observed foreground state, not the predicted later outcome',async t=>{
  const f=await panelFixture(t,[{...more,expect:'Editor opens'},confirm,
    {...menu,observed:'A scoped intermediate prompt for Example is open',candidate:located},confirm,
    {action:'done',outcome:'met',observed:'Editor is visible'},'PASS\nVerified']);
  await f.until('completed');
  const rec=await f.store.getRecording(f.id);
  assert.equal(rec.steps[0].description,'Editor opens');
  assert.equal(rec.steps[0].observed.text,'A scoped intermediate prompt for Example is open');
  const {candidates}=(await f.rpc('record.get',{id:f.id})).value;
  assert.equal(candidates[0].after,rec.steps[0].observed.shot);
  await f.rpc('record.review',{id:f.id,ids:candidates.map(c=>c.id)});
  const draft=await f.rpc('record.draft',{id:f.id});
  assert.ok(draft.ok,JSON.stringify(draft.error));
  assert.ok(draft.value.id,JSON.stringify(draft.value));
  const doc=await f.store.loadFlow(draft.value.id);
  assert.equal(doc.nodes.step1.verify.prompt,rec.steps[0].observed.text);
  assert.equal(doc.nodes.step2.verify.prompt,'Editor is visible');
  assert.deepEqual(f.phases,['plan','confirm','plan','confirm','plan','verify']);
});

test('a panel plan may type non-sensitive command text that was not in the goal, while sensitive text blocks for takeover',async t=>{
  const {inputPlan}=await import('../dist/host/panel-plan.js');
  assert.equal(inputPlan({action:'text',text:'winget list'})?.args.text,'winget list');
  assert.equal(inputPlan({action:'text',text:'winget uninstall --id Tencent.Meeting'})?.args.text,'winget uninstall --id Tencent.Meeting');
  assert.equal(inputPlan({action:'text',text:'winget 卸载'}),undefined,'the text channel stays printable ASCII');
  assert.equal(inputPlan({action:'text',text:'hunter2',sensitive:true}),undefined,'declared sensitive text is never typed');

  const ok=await panelFixture(t,[
    {action:'text',text:'winget list',name:'List installed apps',expect:'WinGet list is visible',outcome:'none'},
    {action:'done',outcome:'met',observed:'Application list shown'},'PASS\nVerified',
  ],{goal:'Use the command line to list installed applications'});
  await ok.until('completed');
  assert.ok(ok.prompts.some(prompt=>prompt.includes('Package managers')),'the planner is told traditional apps may need their own uninstaller');
  assert.ok(ok.trace.some(entry=>Array.isArray(entry)&&entry[0]?.[0]==='text'&&entry[0][1]==='winget list'),'command text was sent without pre-approval');
  assert.equal(ok.smart.view().status,'completed');

  const blocked=await panelFixture(t,[{action:'text',text:'hunter2',sensitive:true,outcome:'none'}],{goal:'Sign in'});
  await blocked.until('blocked');
  assert.match(blocked.smart.view().blockedReason,/Sensitive text|private takeover/i);
  assert.ok(!blocked.trace.some(entry=>Array.isArray(entry)&&entry[0]?.[0]==='text'),'a sensitive literal never reaches the device');
});

test('an invalid non-ASCII text proposal gets one guided re-plan and never blocks a workable ASCII route',async t=>{
  const recovered=await panelFixture(t,[
    {action:'text',text:'腾讯会议',name:'Type the app name',expect:'Search shows the app',outcome:'none'},
    {action:'text',text:'TencentMeeting',name:'Type the ASCII identifier',expect:'Search shows the app',outcome:'none'},
    {action:'done',outcome:'met',observed:'Matching app shown'},'PASS\nVerified',
  ],{goal:'用命令行卸载腾讯会议'});
  await recovered.until('completed');
  assert.ok(recovered.prompts.some(p=>p.includes('这段文本无法通过文字通道发送')),'the model receives an actionable ASCII hint');
  assert.ok(recovered.trace.some(entry=>Array.isArray(entry)&&entry[0]?.[0]==='text'&&entry[0][1]==='TencentMeeting'),'the ASCII command was sent after the guided retry');
  assert.ok(!recovered.trace.some(entry=>Array.isArray(entry)&&entry[0]?.[0]==='text'&&/腾讯/.test(String(entry[0][1]))),'the non-ASCII literal never reaches the device');

  const stuck=await panelFixture(t,[
    {action:'text',text:'腾讯会议',outcome:'none'},
    {action:'text',text:'腾讯会议',outcome:'none'},
  ],{goal:'用命令行卸载腾讯会议'});
  await stuck.until('blocked');
  assert.match(stuck.smart.view().blockedReason,/腾讯会议/,'a repeated invalid proposal names the rejected text for the user');
  assert.ok(!stuck.trace.some(entry=>Array.isArray(entry)&&entry[0]?.[0]==='text'),'neither invalid literal is sent');
});

test('a new distinct action after an uncertain previous result is allowed; only repeats stay blocked',async t=>{
  const handled=await panelFixture(t,[
    {action:'key',keys:['Tab'],name:'Move focus',expect:'Next field focused',outcome:'none'},
    {action:'key',keys:['Enter'],name:'Accept the prompt',expect:'Prompt dismissed',outcome:'uncertain'},
    {action:'done',outcome:'met',observed:'Prompt is gone'},'PASS\nVerified',
  ],{goal:'Answer the prompt'});
  await handled.until('completed');
  assert.ok(handled.trace.some(entry=>Array.isArray(entry)&&entry[0]?.[0]==='keyboard'&&entry[0]?.[1]==='Enter'),'a distinct next key is sent even when the previous outcome is uncertain');
});

test('a garbled IME text input withholds Enter, gives the model a repair hint and lets it clear and retry',async t=>{
  const f=await panelFixture(t,[
    {action:'text',text:'wmic product get name',name:'Type the command',expect:'Prompt shows the command',outcome:'none'},
    {action:'key',keys:['Enter'],name:'Run the command',expect:'Output visible',outcome:'met'},
    'FAIL\nThe visible text is garbled, not wmic product get name',
    {action:'key',keys:['Escape'],name:'Clear the garbled line',expect:'Prompt is empty',outcome:'none'},
    {action:'done',outcome:'met',observed:'Cleared'},'PASS\nVerified',
  ],{goal:'List installed apps from a terminal'});
  await f.until('completed');
  assert.ok(f.prompts.some(prompt=>prompt.includes('IME may have composed')),'the model gets the IME repair hint after the withheld Enter');
  const batches=f.trace.filter(entry=>Array.isArray(entry));
  assert.ok(batches.some(batch=>batch[0]?.[0]==='text'&&batch[0][1]==='wmic product get name'));
  assert.ok(batches.some(batch=>batch[0]?.[0]==='keyboard'&&batch[0][1]==='Escape'),'the model cleared the line instead of blocking');
  assert.ok(!batches.some(batch=>batch[0]?.[0]==='keyboard'&&batch[0][1]==='Enter'),'the mismatched Enter was never sent');
});

test('a transient screen-capture failure is retried locally before the model or user is disturbed',async t=>{
  const f=await panelFixture(t,[{action:'done',outcome:'met',observed:'Desktop visible'},'PASS\nVerified'],{snapshotFailures:2});
  await f.until('completed');
  assert.equal(f.planCount??f.plans.length,1,'the model was asked only once after the capture recovered');
  assert.equal(f.prompts.filter(p=>p.includes('Drive a real computer')).length,1);
  assert.equal(f.smart.view().status,'completed');
});

test('a persistent capture failure blocks with the real error message instead of a generic reason',async t=>{
  const f=await panelFixture(t,[{action:'done'}],{snapshotFailures:100});
  await f.until('blocked');
  assert.match(f.smart.view().blockedReason,/Could not capture the screen/);
  assert.match(f.smart.view().blockedReason,/temporary transport reset/,'the underlying error text is kept for diagnosis');
});

test('interactive panel text is sent in short chunks with pauses so long commands stay intact',async t=>{
  const command='abcdefghijklmnopqrstuvwxyz0123456789abcdefghijklmnopqrstuvwxyz0123456789';
  const f=await panelFixture(t,[
    {action:'text',text:command,name:'Type a long command',expect:'Prompt shows the command',outcome:'none'},
    {action:'done',outcome:'met',observed:'Command shown'},'PASS\nVerified',
  ],{goal:'Type a command in the terminal'});
  await f.until('completed');
  const batch=f.trace.filter(entry=>Array.isArray(entry)&&entry[0]?.[0]==='text')[0];
  const chunks=batch.filter(e=>e[0]==='text');
  assert.ok(chunks.length>=3,'long text is split into multiple text events');
  assert.ok(chunks.every(e=>e[1].length<=24),'each interactive chunk is at most 24 characters');
  assert.equal(chunks.map(e=>e[1]).join(''),command,'chunks concatenate to the exact command');
  assert.ok(batch.some(e=>e[0]==='delay'&&e[1]>=45),'pauses separate the chunks');
});

test('panel generation branches around already satisfied input modes without changing the recording',async t=>{
  const f=await panelFixture(t,[{action:'key',keys:['ShiftLeft'],name:'切换到英文输入法',expect:'输入法为英文'},
    {action:'done',outcome:'met',observed:'当前输入模式为英文'},'PASS\nVerified']);
  await f.until('completed');
  const {candidates}=(await f.rpc('record.get',{id:f.id})).value;
  await f.rpc('record.review',{id:f.id,ids:candidates.map(c=>c.id)});
  const draft=await f.rpc('record.draft',{id:f.id});
  assert.ok(draft.ok,JSON.stringify(draft.error));
  assert.equal(draft.value.checks,1);
  const doc=await f.store.loadFlow(draft.value.id);
  assert.equal(doc.nodes[doc.start].type,'vision_classify');
  assert.equal(doc.nodes[doc.start].next.needed,'step1');
  assert.equal(doc.nodes[doc.start].next.ready,'done');
  assert.equal(doc.nodes[doc.nodes[doc.start].next.unknown].type,'human');
  assert.equal(f.trace.filter(Array.isArray).length,1);
});

test('only a reviewed public search term named by the goal and acceptance condition is fixed',async t=>{
  const f=await panelFixture(t,[{...more,target:'Search',name:'Focus search field'},confirm,
    {action:'text',text:'Example',outcome:'met',observed:'Search is focused',expect:'Results visible'},
    {action:'done',outcome:'met',observed:'Matching results'},'PASS\nVerified'],{expected:'Example results'});
  await f.until('completed');
  const {candidates}=(await f.rpc('record.get',{id:f.id})).value;
  for (const all of [true,false]){
    await f.rpc('record.review',{id:f.id,ids:(all?candidates:candidates.slice(1)).map(c=>c.id)});
    const draft=await f.rpc('record.draft',{id:f.id});
    assert.ok(draft.ok,JSON.stringify(draft.error));
    if (!all) {
      assert.equal(draft.value.id,undefined,'excluding the focus step cannot create unbound text');
      assert.equal(draft.value.summary.phase,'review');
      assert.equal(draft.value.summary.items[0].reason,'FIELD_REQUIRED');
      continue;
    }
    const doc=await f.store.loadFlow(draft.value.id);
    const typed=Object.values(doc.nodes).find(n=>n.type==='text');
    assert.equal(typed.config.target,'Search');
    assert.equal(typed.config.text,'Example');
    assert.deepEqual(Object.keys(doc.inputs),[]);
  }
});

test('a single-frame override works with a native-capable host',async t=>{
  const native=recordingAgent([]);
  const f=await panelFixture(t,[{action:'done'},'PASS\nVerified'],{native,planner:'single'});
  await f.until('completed');
  assert.equal(native.trace.inputs.length,0);
  assert.equal(f.plans.length,1);
  assert.equal(f.smart.view().observation.nativeRequests,0);
});

test('old panel recordings derive the next intermediate state from a contiguous reviewed before-frame',async t=>{
  const f=await panelFixture(t,[{...more,expect:'Final document appears'},confirm,
    {...menu,observed:undefined,candidate:located},confirm,{action:'done'},'PASS\nVerified',
    {name:'Open',expect:'Document confirmation window is open'}]);
  await f.until('completed');
  const {candidates}=(await f.rpc('record.get',{id:f.id})).value;
  await f.rpc('record.review',{id:f.id,ids:candidates.map(c=>c.id)});
  const draft=await f.rpc('record.draft',{id:f.id});
  assert.ok(draft.ok,JSON.stringify(draft.error));
  const doc=await f.store.loadFlow(draft.value.id);
  assert.equal(doc.nodes.step1.verify.prompt,'Document confirmation window is open');
  assert.equal(f.stepsLeft(),0);
  await f.rpc('record.review',{id:f.id,ids:[candidates[0].id]});
  const part=await f.rpc('record.draft',{id:f.id});
  assert.ok(part.ok,JSON.stringify(part.error));
  const other=await f.store.loadFlow(part.value.id);
  assert.equal(other.nodes.step1.verify.prompt,'Final document appears');
  assert.notEqual(part.value.id,draft.value.id);
});

test('opt-in automatic arrangement runs a distinct isolated agent after evidence and never replays',async t=>{
  const native=recordingAgent([
    {action:'key',key:'ShiftLeft',name:'切换输入法',expect:'英文输入'},
    {action:'done',outcome:'met',observed:'任务栏输入法已由“中”变为“英”'},
    {steps:[{index:1,mode:'ensure',title:'检查英文输入',ready:'输入模式为英文',needed:'输入模式为中文，可用 Shift 切换'}]},
  ]);
  const f=await panelFixture(t,['PASS\nVerified'],{native,autoArrange:true,settings:{
    defaultModel:{provider:'fixture',model:'record'},reasoningEffort:'fast',
    orchestrationModel:{provider:'fixture',model:'arrange'},orchestrationReasoningEffort:'deep',
  }});
  await f.until('completed');
  let status;
  for(let i=0;i<80;i++){
    status=(await f.rpc('state')).value.drafts[f.id];
    if(['failed','ready','review'].includes(status?.phase))break;
    await new Promise(r=>setTimeout(r,10));
  }
  assert.equal(status?.phase,'ready',JSON.stringify(status));
  assert.equal(status.checks,1);
  assert.equal(status.automatic,true);
  const doc=await f.store.loadFlow(status.workflowId);
  assert.equal(doc.sourceRecording,f.id);
  assert.equal(doc.nodes[doc.start].config.labels.ready,'输入模式为英文');
  assert.equal(doc.nodes.step1.config.key,'ShiftLeft');
  assert.equal((await f.store.getRecording(f.id)).review,undefined,'no general approval granted');
  assert.deepEqual(native.trace.scopes,[['next_action'],['next_action'],['propose_workflow']]);
  assert.deepEqual(native.trace.routes,[
    {provider:'fixture',model:'record',reasoningEffort:'fast'},
    {provider:'fixture',model:'arrange',reasoningEffort:'deep'},
  ]);
  assert.equal(native.trace.screens.length,2);
  assert.equal(native.trace.disposed,2);
  assert.equal(f.trace.filter(Array.isArray).length,1);
  assert.equal(f.runner.activeRun(),undefined);
});

test('an unconfirmed step requires manual review even when auto arrangement is on',async t=>{
  const f=await panelFixture(t,[more,confirm,{action:'done'},'PASS\nVerified'],{autoArrange:true});
  await f.until('completed');
  await new Promise(r=>setTimeout(r,70));
  const status=(await f.rpc('state')).value.drafts[f.id];
  assert.equal(status.phase,'review');
  assert.equal((await f.store.getRecording(f.id)).review,undefined);
  assert.equal(f.smart.view().workflowId,undefined);
  assert.equal(f.prompts.length,4);
});

test('manual recording can use smart or sequential generation, bad proposals cannot insert HID or save a draft',async t=>{
  const {device,smart,recorder,services,trace,rpc,store}=await setup(t);
  await store.saveSettings({orchestrationModel:{provider:'fixture',model:'planner'},orchestrationReasoningEffort:'deep'});
  const rec=await recorder.start(device,'Fixture');
  await recorder.markStep(device,'切换输入法到英文','由中文变为英文');
  await smart.humanInput(device,[['keyboard','ShiftLeft',true],['delay',80],['keyboard','ShiftLeft',false]]);
  await recorder.stop();
  const {id}=rec;
  const {candidates}=(await rpc('record.get',{id})).value;
  await rpc('record.review',{id,ids:candidates.map(s=>s.id)});
  const script=[
    {steps:[{index:1,mode:'keep',action:{type:'key',key:'Enter'}}]},
    {steps:[{index:1,mode:'ensure',title:'Input mode',ready:'English mode',needed:'Chinese input active'}]}
  ];
  const requests=[];
  services.llm.stream=async function* (args){requests.push(args);yield {type:'text-delta',text:JSON.stringify(script.shift())};};
  const before=trace.length;
  const bad=await rpc('record.draft',{id,mode:'smart'});
  assert.equal(bad.ok,false);
  assert.equal((await store.listWorkflows()).length,0);
  const generated=await rpc('record.draft',{id,mode:'smart'});
  assert.ok(generated.ok,JSON.stringify(generated.error));
  assert.ok(requests.length && requests.every(r=>r.model==='planner' && r.provider==='fixture' && r.reasoningEffort==='deep'));
  assert.equal(generated.value.checks,1);
  const quick=await rpc('record.draft',{id,mode:'sequence'});
  assert.equal(quick.value.checks,0);
  assert.notEqual(generated.value.id,quick.value.id);
  assert.equal(requests.length,2);
  assert.equal(requests[0].messages[0].content.length,1);
  assert.equal(requests[0].tools[0].name,'propose_workflow');
  assert.equal(trace.length,before);
});

test('an offline plan merges reviewed focus and input and binds a public search default without adding an input',async t=>{
  const f=await panelFixture(t,[{...more,target:'Search'},confirm,
    {action:'text',text:'Example',outcome:'met',observed:'Search is focused',expect:'Example appears'},
    {action:'done',outcome:'met',observed:'One Example result'},'PASS\nVerified',
    {steps:[{index:1,mode:'keep'},{index:2,mode:'merge',parameter:'Application'}]}],{expected:'Example results'});
  await f.until('completed');
  const {candidates}=(await f.rpc('record.get',{id:f.id})).value;
  await f.rpc('record.review',{id:f.id,ids:candidates.map(c=>c.id)});
  const result=await f.rpc('record.draft',{id:f.id,mode:'smart'});
  assert.ok(result.ok,JSON.stringify(result.error));
  assert.equal(result.value.summary.merged,1);
  const doc=await f.store.loadFlow(result.value.id);
  const step=doc.nodes[doc.start];
  assert.equal(step.type,'text');
  assert.equal(step.config.target,'Search');
  assert.equal(step.config.text,'{{inputs.searchTerm}}');
  assert.equal(doc.inputs.searchTerm.default,'Example');
  assert.equal(doc.inputs.searchTerm.description,'Application');
  assert.equal(step.verify.prompt,'One {{inputs.searchTerm}} result');
  assert.equal(f.trace.filter(Array.isArray).length,2);
});

const layoutDraft = {
  version:2,name:'Preferences',start:'open',limits:{actionSettleMs:0},nodes:{
    open:{type:'shortcut',config:{keys:['MetaLeft','KeyI']},verify:{mode:'vision',prompt:'Preferences open with Tools visible',settleMs:0,pollMs:2000,timeoutSec:1},next:{next:'pick'}},
    pick:{type:'click',config:{target:'Tools',context:'Preferences sidebar'},verify:{mode:'vision',prompt:'Tools open'},next:{next:'done'}},
    done:{type:'end',config:{result:'success'}},
  }
};
const layoutPlan={reason:'Sidebar collapsed',edits:[{id:'open',verify:'Preferences open'},{id:'pick',prepareBefore:{target:'Maximize',context:'Preferences title bar',ready:'Tools visible',needed:'Narrow window with sidebar hidden and Maximize available'}}]};

test('failed strict run keeps evidence and remains paused when a reviewed repair is saved separately',async t=>{
  const {device,flows,store,runner,rpc,services,trace,attachments}=await setup(t);
  const root=await flows.save({id:'layout-demo',document:layoutDraft,strict:true});
  const yaml=await store.readWorkflowYaml(root.document.id);
  const prompts=[];
  services.llm.stream=async function*(opts){
    if(opts.tools?.[0]?.name==='propose_repair'){
      prompts.push(opts.messages[0].content);
      yield {type:'text-delta',text:JSON.stringify(layoutPlan)};
    }else yield {type:'text-delta',text:'FAIL\nWindow open but navigation collapsed'};
  };
  const r=await runner.start(root.document.id,device.id,{strictReplay:true,expected:'Tools open'});
  await waitFor(()=>!!r.awaiting&&runner.runtimes.get(r.id)?.waiter);
  assert.equal(r.trace.length,0);
  assert.match(r.awaiting.evidence,/node-open-after/);
  assert.ok((await store.readImage(r.awaiting.evidence)).length);
  const before=trace.length, images=attachments.length;
  const result=await rpc('run.repair.preview',{id:r.id,hint:'Maximize if hidden'});
  assert.ok(result.ok,JSON.stringify(result.error));
  assert.equal(prompts[0].length,1);
  assert.match(prompts[0][0].text,/navigation collapsed/);
  assert.equal(result.value.changes.length,2);
  assert.equal((await store.listWorkflows()).length,1);
  const request={id:r.id,ticket:result.value.ticket};
  const saved=await rpc('run.repair.save',request);
  assert.ok(saved.ok,JSON.stringify(saved.error));
  assert.ok(!(await rpc('run.repair.save',request)).ok);
  const copy=await store.loadFlow(saved.value.id);
  assert.equal(copy.nodes.open.verify.prompt,'Preferences open');
  assert.equal(copy.nodes.pick.config.target,'Tools');
  assert.equal(copy.nodes.open.next.next,'prepare_pick');
  assert.equal(copy.nodes.inspect_pick.config.operatorOnly,true);
  assert.equal(await store.readWorkflowYaml(root.document.id),yaml);
  assert.equal(r.status,'paused');
  assert.deepEqual(r.awaiting.actions,['abort']);
  assert.equal(trace.length,before);
  assert.equal(attachments.length,images);
  const other=await rpc('run.repair.preview',{id:r.id});
  await flows.patch(root.document.id,[{op:'update_node',id:'open',name:'Edited'}]);
  assert.equal((await rpc('run.repair.save',{id:r.id,ticket:other.value.ticket})).ok,false);
  assert.equal((await rpc('run.repair.preview',{id:r.id})).ok,false);
  await runner.control(r.id,'abort');
  await waitFor(()=>!runner.activeRun());
});

test('repairs of an aborted fixed version stay bound to its own assets and never need its editable source',async t=>{
  const {flows,store,rpc,services}=await setup(t);
  const {snapshotRoute,fingerprint}=await import('../dist/host/flow/route.js');
  await flows.save({id:'base',document:layoutDraft,strict:true});
  const route=await snapshotRoute(store,'base','Tools open');
  const id=await store.saveFixed(route,'run-demo');
  await store.deleteWorkflow('base');
  const r={id:'run-stopped',schema:2,status:'aborted',workflowId:id,currentNodeId:'open',steps:[],trace:[],
    awaiting:{kind:'failure',nodeId:'open',actions:['abort'],message:'Window too small'},
    route:{digest:fingerprint(route),fixed:true,expected:'Tools open'}};
  await store.saveRunShot(r.id,Buffer.from('demo'),'node-open-after');
  await store.saveRunShot(r.id,Buffer.from('wrong'),'node-other-after');
  await store.saveRun(r);
  assert.match((await rpc('run.get',{id:r.id})).value.run.awaiting.evidence,/node-open-after/);
  services.llm.stream=async function*(){yield {type:'text-delta',text:JSON.stringify(layoutPlan)}};
  const result=await rpc('run.repair.preview',{id:r.id});
  assert.ok(result.ok,JSON.stringify(result.error));
  const saved=await rpc('run.repair.save',{id:r.id,ticket:result.value.ticket});
  assert.ok(saved.ok,JSON.stringify(saved.error));
  assert.ok((await store.loadFlow(saved.value.id)).nodes.reveal_pick);
  assert.equal(fingerprint((await store.readFixed(id)).route),fingerprint(route));
});

test('a blocked strict run automatically drafts a conditional preparation without granting new input',async t=>{
  const {device,flows,store,runner,services,trace}=await setup(t);
  const root=await flows.save({id:'auto-guide',document:layoutDraft,strict:true});
  const original=await store.readWorkflowYaml(root.document.id);
  await store.saveSettings({aiAutoRepair:true,aiAutoDecide:true,aiDecideAfterSec:3});
  let repairs=0;
  services.llm.stream=async function*(req){
    if(req.tools?.[0]?.name!=='propose_repair'){yield {type:'text-delta',text:'FAIL\nGroup folded'};return;}
    repairs++;
    yield {type:'text-delta',text:JSON.stringify({reason:'Collapsed group',edits:[
      {id:'open',verify:'Preferences visible'},
      {id:'pick',prepareBefore:{target:'Show section',context:'Editor navigation group',
        ready:'Tools item is visible',needed:'Tools group is collapsed and Show section is available'}}
    ]})};
  };
  const r=await runner.start('auto-guide',device.id,{strictReplay:true,expected:'Tools open'});
  await waitFor(()=>r.awaiting?.analysis==='scheduled');
  const sent=trace.length;
  for(let n=0;n<250 && r.awaiting?.analysis!=='ready';n++)await new Promise(res=>setTimeout(res,20));
  assert.equal(r.awaiting?.analysis,'ready');
  assert.equal(r.status,'paused');
  assert.deepEqual(r.awaiting.actions,['abort']);
  assert.equal(repairs,1);
  assert.equal(r.awaiting.hot.candidates[0].id,r.repairs[0].candidateId);
  assert.equal(trace.length,sent);
  assert.equal(await store.readWorkflowYaml('auto-guide'),original);
  const draft=await store.loadFlow(r.repairs[0].candidateId);
  assert.equal(draft.nodes.reveal_pick.config.navigationOnly,true);
  assert.equal(draft.nodes.reveal_pick.config.target,'Show section');
  assert.equal(draft.nodes.prepare_pick.next.ready,'pick');
  await runner.control(r.id,'abort');
  await waitFor(()=>!runner.activeRun());
});

test('smart generation can remove incidental constraints from navigation but not from an irreversible postcondition',async t=>{
  const f=await panelFixture(t,[more,confirm,{...menu,candidate:located,observed:'Menu visible with 18 items'},confirm,
    {action:'done',outcome:'met',observed:'Exact result verified'},'PASS\nDone',
    {steps:[{index:1,mode:'keep',postcondition:'Menu visible'},{index:2,mode:'keep',postcondition:'Anything'}]}]);
  await f.until('completed');
  const {candidates}=(await f.rpc('record.get',{id:f.id})).value;
  await f.rpc('record.review',{id:f.id,ids:candidates.map(c=>c.id)});
  const result=await f.rpc('record.draft',{id:f.id,mode:'smart'});
  assert.ok(result.ok,JSON.stringify(result.error));
  const doc=await f.store.loadFlow(result.value.id);
  assert.equal(doc.nodes.step1.verify.prompt,'Menu visible');
  assert.equal(doc.nodes.step2.verify.prompt,'Exact result verified');
});

test('a malformed repair is corrected offline once, without leaking rejected fields or replaying input',async t=>{
  const {flows,store,services,trace,rpc,attachments}=await setup(t);
  const {snapshotRoute,fingerprint}=await import('../dist/host/flow/route.js');
  await flows.save({id:'recovery',document:layoutDraft,strict:true});
  const route=await snapshotRoute(store,'recovery','Tools open');
  const r={id:'run-correction',schema:2,status:'aborted',workflowId:'recovery',steps:[],trace:[],
    awaiting:{kind:'failure',nodeId:'open',actions:['abort'],message:'Window too narrow'},
    route:{digest:fingerprint(route),fixed:false,expected:'Tools open'}};
  await store.saveRun(r);
  const prompts=[];
  const invalid=JSON.stringify({reason:'DO-NOT-ECHO',edits:[{id:'open',prepareBefore:layoutPlan.edits[1].prepareBefore}]});
  const script=[invalid,JSON.stringify(layoutPlan),'broken','still broken',
    JSON.stringify({reason:'unsafe',edits:[{id:'pick',prepareBefore:{...layoutPlan.edits[1].prepareBefore,target:'Delete'}}]})];
  services.llm.stream=async function*(req){
    prompts.push(req.messages[0].content[0].text);
    yield {type:'text-delta',text:script.shift()};
  };
  const repaired=await rpc('run.repair.preview',{id:r.id});
  assert.ok(repaired.ok,JSON.stringify(repaired.error));
  assert.equal(repaired.value.corrected,true);
  assert.equal(repaired.value.changes.length,2);
  assert.equal(prompts.length,2);
  assert.match(prompts[1],/Host validation feedback.*open.prepareBefore/);
  assert.doesNotMatch(prompts[1],/DO-NOT-ECHO/);
  const failed=await rpc('run.repair.preview',{id:r.id});
  assert.equal(failed.error.code,'kvmflow/INVALID_REPAIR_FORMAT');
  assert.equal(prompts.length,4);
  const denied=await rpc('run.repair.preview',{id:r.id});
  assert.equal(denied.error.code,'kvmflow/INVALID_REPAIR_UNSAFE');
  assert.equal(prompts.length,5);
  assert.equal((await store.listWorkflows()).length,1);
  assert.equal(attachments.length,0);
  assert.equal(trace.length,0);
});

test('a failed prepared workflow can be repaired again, with its previous path and attempt visible and the source untouched',async t=>{
  const {flows,store,services,trace,rpc,attachments}=await setup(t);
  const {snapshotRoute,fingerprint}=await import('../dist/host/flow/route.js');
  const {compileRepair}=await import('../dist/host/flow/repair.js');
  const {document}=await flows.save({id:'first',document:layoutDraft,strict:true});
  const proposed=compileRepair(document,JSON.stringify({reason:'Narrow',edits:[
    {id:'pick',prepareBefore:{target:'Expand',context:'Group',ready:'Group open',needed:'Group folded'}}]}));
  const view=await flows.save({id:'prepared',document:proposed.document,strict:true});
  await store.saveLayout('prepared',{version:1,nodes:{pick:{x:701,y:120},reveal_pick:{x:465,y:221}}});
  const route=await snapshotRoute(store,'prepared','Tools visible');
  const r={id:'run-prepared',schema:2,status:'aborted',workflowId:'prepared',steps:[],currentNodeId:'pick',
    awaiting:{kind:'human',operatorOnly:true,options:[{name:'relocate'}],nodeId:'pick',actions:['abort'],message:'The row is clipped'},
    trace:[{nodeId:'prepare_pick',workflowId:'prepared',port:'needed',status:'ok'},
      {nodeId:'reveal_pick',workflowId:'prepared',status:'retried',reason:'Private diagnostic detail'}],
    route:{digest:fingerprint(route),fixed:false,expected:route.expected}};
  await store.saveRun(r);
  const messages=[];
  services.llm.stream=async function*(req){
    messages.push(req.messages[0].content[0].text);
    yield {type:'text-delta',text:JSON.stringify({reason:'Clipping',edits:[{id:'pick',prepareBefore:{
      target:'Maximize',context:'Window title',ready:'Window maximized',needed:'Window restored with Maximize button'}}]})};
  };
  const req=await rpc('run.repair.preview',{id:r.id,hint:'Use window state instead'});
  assert.ok(req.ok,JSON.stringify(req.error));
  const prompt=JSON.parse(messages[0].split('\n').at(-1));
  assert.equal(prompt.nodes.find(n=>n.id==='pick').existingPath[0].target,'Expand');
  assert.deepEqual(prompt.pathVisits,[{stage:1,decision:'needed',result:'retried'}]);
  assert.doesNotMatch(messages[0],/Private diagnostic detail/);
  assert.equal(req.value.changes[0].previous[0].target,'Expand');
  assert.equal(req.value.changes[0].stages[0].target,'Maximize');
  const saved=await rpc('run.repair.save',{id:r.id,ticket:req.value.ticket});
  assert.ok(saved.ok,JSON.stringify(saved.error));
  const copy=await store.loadFlow(saved.value.id);
  assert.equal(copy.nodes.reveal_pick.config.target,'Maximize');
  assert.equal(copy.nodes.pick.config.target,'Tools');
  assert.equal(copy.nodes.prepare_pick.config.labels.ready,'Window maximized');
  assert.deepEqual(await store.readLayout(copy.id),await store.readLayout('prepared'));
  assert.equal(copy.name.split('修复草稿').length,2);
  assert.equal(await store.readWorkflowYaml('prepared'),view.yaml);
  assert.equal(attachments.length,0);
  assert.equal(trace.length,0);
});

async function hot(rpc, endpoint, run, more = {}) {
  const result = await rpc('run.hot.' + endpoint, { id: run.id, pause: run.awaiting?.hot?.id, ...more });
  assert.ok(result.ok, JSON.stringify(result.error));
  return result.value;
}
const suspended = (runner, r) => r.status === 'paused' && !!runner.runtimes.get(r.id)?.waiter;
const keyPresses = trace => trace.filter(Array.isArray).filter(batch => batch.some(e => e[0] === 'keyboard' && e[2])).length;

test('hot recheck of a sent shortcut uses fresh evidence, follows the approved repair and never repeats input', async t => {
  const {device, flows, runner, services, rpc, trace, store, client} = await setup(t);
  const data = await (await import('./support/jpeg.mjs')).desktop(87);
  client.snapshot = async () => ({data, capturedAt: Date.now()});
  await flows.save({id:'hot-sent', document:layoutDraft, strict:true});
  const original = await store.readWorkflowYaml('hot-sent');
  let ready = false;
  const seen = [];
  services.llm.stream = async function*(req) {
    const prompt = req.messages[0].content[0].text;
    seen.push(prompt);
    const text = req.tools?.[0]?.name === 'propose_repair' ? JSON.stringify(layoutPlan) : !ready ? 'FAIL\nNarrow' :
      prompt.startsWith('Classify') ? '{"label":"ready","reason":"Visible"}' :
      prompt.startsWith('Find the requested') ? '{"status":"unique","x":0.6,"y":0.4}' :
      prompt.includes('confirmed') ? '{"confirmed":true}' : 'PASS\nVisible';
    yield {type:'text-delta', text};
  };
  const r = await runner.start('hot-sent', device.id, {strictReplay:true, expected:'Tools open'});
  await waitFor(() => suspended(runner, r));
  assert.equal(r.awaiting.hot.mode, 'verify');
  assert.equal(keyPresses(trace), 1);
  const proposal = await rpc('run.repair.preview',{id:r.id});
  const saved = await rpc('run.repair.save',{id:r.id,ticket:proposal.value.ticket});
  assert.equal(r.awaiting.hot.candidates[0].id, saved.value.id);
  const plan = await hot(rpc,'preview',r,{workflowId:saved.value.id});
  assert.equal(plan.entry,'open');
  assert.ok(plan.changes.some(c => c.id === 'prepare_pick'));
  const first = r.awaiting.hot.id, count = seen.length;
  await hot(rpc,'apply',r,{ticket:plan.ticket});
  await waitFor(() => suspended(runner, r));
  assert.notEqual(first, r.awaiting.hot.id);
  assert.equal(r.awaiting.hot.mode,'verify');
  assert.match(r.awaiting.evidence,/recheck/);
  assert.equal(seen.length,count + 1);
  assert.match(seen.at(-1), /Preferences open/);
  assert.equal(keyPresses(trace),1);
  assert.equal((await rpc('run.hot.apply',{id:r.id,pause:first,ticket:plan.ticket})).ok,false);
  ready = true;
  const next = await hot(rpc,'preview',r,{workflowId:r.workflowId});
  const confirm = {id:r.id, pause:r.awaiting.hot.id, ticket:next.ticket};
  const results = await Promise.all([rpc('run.hot.apply',confirm),rpc('run.hot.apply',confirm)]);
  assert.equal(results.filter(x => x.ok).length,1);
  await waitFor(() => !runner.activeRun() || suspended(runner,r));
  assert.equal(r.status,'succeeded',r.reason + ' ' + seen.map(s=>s.slice(0,60)));
  assert.equal(keyPresses(trace),1);
  assert.deepEqual(r.trace.map(s => s.nodeId), ['open','prepare_pick','pick','done']);
  assert.equal(r.route.verification.passed,true);
  assert.equal(r.hotChanges.length,2);
  assert.equal(await store.readWorkflowYaml('hot-sent'),original);
  await assert.rejects(flows.publish(r.id),/strict trial/);
});

test('operator pause takes effect at a safe boundary and an edited copy continues with variables and limits intact', async t => {
  const {device, flows, runner, rpc, store, trace} = await setup(t);
  const document = {version:2, name:'Manual', start:'seed', vars:{v:0},limits:{actionSettleMs:0},nodes:{
    seed:{type:'set',config:{assign:{v:'31'}},next:{next:'wait'}},
    wait:{type:'delay',config:{ms:400},next:{next:'next'}},
    next:{type:'key',config:{key:'KeyA'},next:{next:'end'}},
    end:{type:'end',config:{result:'success', outputs:{value:'{{vars.v}}'}}}
  }};
  await flows.save({id:'hot-boundary', document, strict:true});
  const r = await runner.start('hot-boundary',device.id);
  await waitFor(()=>r.currentNodeId==='wait');
  await runner.control(r.id,'pause');
  await waitFor(()=>suspended(runner,r));
  assert.equal(r.awaiting.nodeId,'next');
  assert.equal(r.awaiting.hot.mode,'before');
  assert.equal(keyPresses(trace),0);
  const copy = await hot(rpc,'edit',r);
  const draft = await store.loadFlow(copy.id);
  draft.nodes.next.config.key='KeyB';
  draft.nodes.wait.next.next='check';
  draft.nodes.check={type:'vision_check',config:{prompt:'Is this the same window?',settleMs:0},next:{true:'next',false:'end'}};
  await flows.save({id:copy.id,document:draft,strict:true});
  const plan = await hot(rpc,'preview',r,{workflowId:copy.id});
  assert.equal(plan.entry,'check');
  assert.equal(plan.changes.find(c=>c.id==='next').after.config.key,'KeyB');
  await flows.patch(copy.id,[{op:'update_node',id:'next',name:'Changed after review'}]);
  const scope={id:r.id,pause:r.awaiting.hot.id};
  assert.equal((await rpc('run.hot.apply',{...scope,ticket:plan.ticket})).ok,false);
  assert.equal((await rpc('run.hot.preview',{...scope,workflowId:'other'})).ok,false);
  assert.equal(keyPresses(trace),0);
  const refreshed = await hot(rpc,'preview',r,{workflowId:copy.id});
  await hot(rpc,'apply',r,{ticket:refreshed.ticket});
  await waitFor(()=>!runner.activeRun());
  assert.equal(r.status,'succeeded',r.reason);
  assert.equal(String(r.outputs.value),'31');
  assert.equal(r.vars.v,'31');
  assert.equal(keyPresses(trace),1);
  assert.match(JSON.stringify(trace),/KeyB/);
  assert.equal(r.trace[0].workflowId,'hot-boundary');
  assert.equal(r.trace.at(-1).workflowId,copy.id);
  assert.deepEqual(r.trace.map(s=>s.nodeId),['seed','wait','check','next','end']);
  assert.equal((await store.loadFlow('hot-boundary')).nodes.next.config.key,'KeyA');
});

test('an unconnected output can be wired during the pause without replaying the completed node', async t => {
  const {device,flows,runner,rpc,trace,store}=await setup(t);
  await flows.save({id:'hot-port',strict:true,document:{version:2,name:'Missing edge',start:'press',limits:{actionSettleMs:0},nodes:{
    press:{type:'key',config:{key:'KeyA'}},done:{type:'end',config:{result:'success'}}
  }}});
  const run=await runner.start('hot-port',device.id,{strictReplay:true,expected:'Done'});
  await waitFor(()=>suspended(runner,run));
  assert.equal(run.awaiting.hot.mode,'edge');
  const scope={id:run.id,pause:run.awaiting.hot.id,workflowId:run.workflowId};
  assert.equal((await rpc('run.hot.preview',scope)).ok,false);
  const doc=await store.loadFlow(run.workflowId);
  doc.nodes.press.next.next='press';
  await flows.save({id:run.workflowId,document:doc});
  assert.equal((await rpc('run.hot.preview',scope)).ok,false);
  doc.nodes.press.next.next='done';
  doc.vars={newScope:1};
  await flows.save({id:run.workflowId,document:doc});
  assert.equal((await rpc('run.hot.preview',scope)).ok,false);
  doc.vars={};
  await flows.save({id:run.workflowId,document:doc});
  const plan=await hot(rpc,'preview',run,scope);
  assert.equal(plan.entry,'done');
  await hot(rpc,'apply',run,{ticket:plan.ticket});
  await waitFor(()=>!runner.activeRun());
  assert.equal(run.status,'succeeded',run.reason);
  assert.equal(keyPresses(trace),1);
  assert.deepEqual(run.trace.map(s=>s.nodeId),['press','done']);
});

test('hot retry re-enters the edited preparation guard after an earlier navigation click, without replaying the shortcut', async t => {
  const {device,flows,runner,rpc,trace,store,services,client}=await setup(t);
  const {compileRepair}=await import('../dist/host/flow/repair.js');
  const data=await (await import('./support/jpeg.mjs')).desktop(87);
  client.snapshot=async()=>({data,capturedAt: Date.now()});
  const {document}=await flows.save({id:'plain',document:layoutDraft,strict:true});
  const old=compileRepair(document,JSON.stringify({reason:'Folded',edits:[
    {id:'pick',prepareBefore:{target:'Expand',context:'Preferences sidebar',ready:'Group open',needed:'Group collapsed'}}]}));
  await flows.save({id:'prepared-hot',document:old.document,strict:true});
  const original=await store.readWorkflowYaml('prepared-hot');
  let revised=false;
  const guards=[];
  services.llm.stream=async function*(req) {
    const prompt=req.messages[0].content[0].text;
    let text='PASS\nOpened';
    if (req.tools?.[0]?.name === 'propose_repair') text=JSON.stringify({reason:'Clipped',edits:[layoutPlan.edits[1]]});
    else if (prompt.startsWith('Classify')) {
      guards.push(prompt);
      text=JSON.stringify({label:revised?'ready':'needed',reason:'visible state'});
    } else if (prompt.startsWith('Find the requested')) {
      text=!revised && !prompt.includes('Expand') ? '{"status":"blocked"}' : '{"status":"unique","x":0.6,"y":0.4,"simple":true,"navigation":true}';
    } else if (prompt.includes('"confirmed"')) text='{"confirmed":true}';
    yield {type:'text-delta',text};
  };
  const r=await runner.start('prepared-hot',device.id,{strictReplay:true,expected:'Tools open'});
  await waitFor(()=>suspended(runner,r));
  assert.equal(r.awaiting.nodeId,'pick',r.reason);
  assert.equal(r.awaiting.hot.mode,'before');
  assert.equal(keyPresses(trace),1);
  const proposed=await rpc('run.repair.preview',{id:r.id});
  assert.ok(proposed.ok,JSON.stringify(proposed.error));
  const draft=await rpc('run.repair.save',{id:r.id,ticket:proposed.value.ticket});
  assert.ok(draft.ok,JSON.stringify(draft.error));
  const plan=await hot(rpc,'preview',r,{workflowId:draft.value.id});
  assert.equal(plan.entry,'prepare_pick');
  assert.equal(guards.length,1);
  revised=true;
  await hot(rpc,'apply',r,{ticket:plan.ticket});
  await waitFor(()=>!runner.activeRun()||suspended(runner,r));
  assert.equal(r.status,'succeeded',r.reason);
  assert.equal(guards.length,2);
  assert.match(guards[1],/Maximize/);
  assert.equal(keyPresses(trace),1);
  assert.deepEqual(r.trace.map(s=>s.nodeId),['open','prepare_pick','reveal_pick','prepare_pick','pick','done']);
  assert.equal(await store.readWorkflowYaml('prepared-hot'),original);
});

test('a sent navigation click with an unconfirmed result pauses for read-only correction even with an error branch', async t => {
  const {device,flows,runner,rpc,trace,store,services,client}=await setup(t);
  const data=await (await import('./support/jpeg.mjs')).desktop(87);
  client.snapshot=async()=>({data,capturedAt:Date.now()});
  const click={type:'click',config:{target:'Expand',context:'Editor',navigation:true,navigationOnly:true},
    verify:{mode:'vision',prompt:'Expanded and a specific tab present',timeoutSec:1,settleMs:0,pollMs:2000},next:{next:'end',error:'failed'}};
  await flows.save({id:'sent-click',strict:true,document:{version:2,name:'Navigation',start:'open',limits:{actionSettleMs:0},nodes:{
    open:click,end:{type:'end',config:{result:'success'}},failed:{type:'end',config:{result:'failure'}}
  }}});
  let ready=false;
  services.llm.stream=async function*(req){
    const p=req.messages[0].content[0].text;
    yield {type:'text-delta',text:p.startsWith('Find the requested')?'{"status":"unique","x":0.6,"y":0.4,"navigation":true,"simple":true}':
      p.includes('"confirmed"')?'{"confirmed":true}':ready?'PASS\nExpanded':'FAIL\nMissing tab'};
  };
  const run=await runner.start('sent-click',device.id,{strictReplay:true,expected:'Panel open'});
  await waitFor(()=>suspended(runner,run));
  assert.equal(run.awaiting.hot.mode,'verify');
  assert.equal(run.disposition,'uncertain');
  assert.ok(run.awaiting.evidence);
  const clicks=()=>trace.filter(Array.isArray).flat().filter(e=>e[0]==='mouse_abs'&&e[1]>0).length;
  assert.equal(clicks(),1);
  await assert.rejects(runner.control(run.id,'retry'),/Strict/);
  const draft=await hot(rpc,'edit',run);
  const doc=await store.loadFlow(draft.id);
  const scope={id:run.id,pause:run.awaiting.hot.id,workflowId:draft.id};
  doc.nodes.open.config.target='Other';
  await flows.save({id:draft.id,document:doc});
  assert.equal((await rpc('run.hot.preview',scope)).ok,false);
  doc.nodes.open.config.target='Expand';
  doc.nodes.open.verify.prompt='Editor expanded';
  await flows.save({id:draft.id,document:doc});
  const plan=await hot(rpc,'preview',run,scope);
  ready=true;
  await hot(rpc,'apply',run,{ticket:plan.ticket});
  await waitFor(()=>!runner.activeRun()||suspended(runner,run));
  assert.equal(run.status,'succeeded',run.reason);
  assert.equal(run.disposition,undefined);
  assert.equal(clicks(),1);
  assert.equal(run.trace[0].status,'retried');
});

test('rerun prefills only public inputs even during the same session', async t=>{
  const {device,flows,runner,rpc}=await setup(t);
  await flows.save({id:'public-prefills',strict:true,document:{version:2,name:'Test',start:'done',
    inputs:{label:{type:'string'},privateField:{type:'secret'}},nodes:{done:{type:'end',config:{result:'success'}}}}});
  await runner.start('public-prefills',device.id,{inputs:{label:'retain',privateField:'private-fixture'}});
  await waitFor(()=>!runner.activeRun());
  assert.deepEqual(runner.rememberedInputs('public-prefills'),{label:'retain'});
  assert.deepEqual((await rpc('run.lastInputs',{workflowId:'public-prefills'})).value.inputs,{label:'retain'});
});

test('fixed trials and secret-bearing workflows keep their own pause and never issue a debug ticket', async t=>{
  const {device,flows,runner,rpc,store,services}=await setup(t);
  const {snapshotRoute}=await import('../dist/host/flow/route.js');
  await flows.save({id:'private-source',document:layoutDraft,strict:true});
  const fixed=await store.saveFixed(await snapshotRoute(store,'private-source','Tools open'),'run-original');
  await flows.save({id:'private-input',document:{...layoutDraft,inputs:{privateField:{type:'secret',required:false}}},strict:true});
  services.llm.stream=async function*(){ yield {type:'text-delta',text:'FAIL\nUnexpected screen'}; };
  for (const workflowId of [fixed,'private-input']) {
    const run=await runner.start(workflowId,device.id,{strictReplay:true,expected:'Tools open'});
    await waitFor(()=>suspended(runner,run));
    assert.equal(run.awaiting.hot,undefined);
    for (const endpoint of ['preview','edit','apply']) {
      const result=await rpc('run.hot.'+endpoint,{id:run.id,pause:'other',workflowId,ticket:'other'});
      assert.equal(result.ok,false);
    }
    await runner.control(run.id,'abort');
    await waitFor(()=>!runner.activeRun());
  }
});

async function aiHotFixture(t, document = layoutDraft) {
  const f = await setup(t);
  const data = await (await import('./support/jpeg.mjs')).desktop(87);
  f.client.snapshot = async () => ({ data, capturedAt: Date.now() });
  await f.flows.save({id:'ai-hot', document, strict:true});
  const prompts = [], routes = [];
  const reply = { plan: {reason:'Navigation ready',edits:[{id:'open',verify:'Preferences window is open'}]} };
  f.services.llm.stream = async function*(req) {
    routes.push({tool:req.tools?.[0]?.name,provider:req.provider,model:req.model,effort:req.reasoningEffort});
    const prompt = req.messages[0].content[0].text;
    prompts.push(prompt);
    const text = req.tools?.[0]?.name === 'propose_repair' ? JSON.stringify(await (reply.repair?.() ?? reply.plan)) :
      reply.screen?.(prompt) ??
      (prompt.startsWith('Find the requested') ? '{"status":"unique","x":0.6,"y":0.4,"simple":true,"navigation":true}' :
        prompt.includes('"confirmed"') ? '{"confirmed":true}' : 'PASS\nVisible');
    yield {type:'text-delta', text};
  };
  const start = async (autoHot = false, strict = true) => {
    const result = await f.rpc('run.start',{workflowId:'ai-hot', deviceId:f.device.id,
      ...(strict ? {strictReplay:true,expected:'Tools open'} : {}),autoHot});
    assert.ok(result.ok,JSON.stringify(result.error));
    return result.value.run;
  };
  const clicks = () => f.trace.filter(Array.isArray).flat().filter(e=>e[0]==='mouse_abs' && e[1]>0).length;
  const stop = async r => { await f.runner.control(r.id,'abort'); await waitFor(()=>!f.runner.activeRun()); };
  return {...f, prompts, routes, reply, start, clicks, stop};
}

test('AI hot repair is opt-in per run, rechecks the already sent shortcut once, then finishes independently', async t => {
  const {runner, flows, store, prompts, routes, reply, trace, clicks, start, rpc} = await aiHotFixture(t);
  await store.saveSettings({aiAutoRepair:false,aiDecideAfterSec:600,
    defaultModel:{provider:'fixture',model:'record'},reasoningEffort:'normal',
    executionModel:{provider:'fixture',model:'run'},executionReasoningEffort:'fast',
    repairModel:{provider:'other',model:'repair'},repairReasoningEffort:'deep'});
  const original = await store.readWorkflowYaml('ai-hot');
  // Reproduce a verifier which fails if the old sidebar requirement is
  // included anywhere, even as background context for the new check.
  reply.screen = prompt => prompt.includes('with Tools visible') ? 'FAIL\nWindow open but sidebar hidden' : undefined;
  let send;
  reply.repair = () => new Promise(resolve => { send = resolve; });
  const r = await start(true, false);
  await waitFor(()=>suspended(runner,r) && send);
  assert.equal(r.awaiting.hot.ai,'pending');
  assert.equal(r.awaiting.analysis,'analyzing');
  assert.ok(r.awaiting.analysisAt);
  send(reply.plan);
  await waitFor(()=>!runner.activeRun() || (suspended(runner,r) && !r.awaiting.hot?.ai));
  assert.equal(r.status,'succeeded',r.awaiting?.analysisMessage ?? r.reason);
  assert.equal(keyPresses(trace),1);
  assert.equal(clicks(),1);
  assert.equal(r.hotChanges[0].automatic,true);
  assert.equal(r.hotChanges[0].mode,'verify');
  assert.ok(routes.some(r=>r.tool==='propose_repair'));
  assert.ok(routes.every(r=>r.tool==='propose_repair'
    ? r.provider==='other' && r.model==='repair' && r.effort==='deep'
    : r.provider==='fixture' && r.model==='run' && r.effort==='fast'),JSON.stringify(routes));
  assert.equal(r.route,undefined,'assisted debug is not a verifiable strict route');
  assert.equal(r.workflowId,r.repairs[0].candidateId);
  assert.equal(await store.readWorkflowYaml('ai-hot'),original);
  assert.equal((await store.loadFlow(r.workflowId)).nodes.open.verify.prompt,'Preferences window is open');
  assert.match(prompts[2], /Success condition: Preferences window is open/);
  assert.doesNotMatch(prompts[2], /Original check|with Tools visible/);
  assert.deepEqual(r.hotChanges[0].changedNodes,['open']);
  await flows.patch(r.workflowId,[{op:'update_node',id:'open',name:'Later draft edit'}]);
  const graph = await rpc('flow.get',{runId:r.id,id:r.workflowId});
  assert.ok(graph.ok,JSON.stringify(graph.error));
  assert.notEqual(graph.value.document.nodes.open.name,'Later draft edit');
  assert.equal(graph.value.document.nodes.open.verify.prompt,'Preferences window is open');
  await assert.rejects(flows.publish(r.id),/strict trial/);
});

test('one-off AI repair adds location context but independently confirms the point with the original selector', async t => {
  const doc=structuredClone(layoutDraft);
  doc.nodes.pick.config.navigation=true;
  const {runner,rpc,reply,prompts,trace,start,clicks} = await aiHotFixture(t,doc);
  reply.plan={reason:'Multiple rows',edits:[{id:'pick',context:'Look below System'}]};
  reply.screen=prompt=>prompt.startsWith('Find the requested')&&!prompt.includes('Look below System')?'{"status":"blocked"}':undefined;
  const r=await start();
  await waitFor(()=>suspended(runner,r));
  assert.equal(r.awaiting.hot.ai,'available');
  assert.equal(clicks(),0);
  const scope={id:r.id,pause:r.awaiting.hot.id,hint:'Look below System'};
  assert.ok((await rpc('run.hot.ai',scope)).ok);
  assert.equal((await rpc('run.hot.ai',scope)).ok,false);
  await waitFor(()=>!runner.activeRun()||suspended(runner,r)&&r.awaiting?.hot?.ai!=='pending');
  assert.equal(r.status,'succeeded',r.awaiting?.analysisMessage ?? r.reason);
  assert.equal(clicks(),1);
  assert.equal(keyPresses(trace),1);
  assert.equal(r.hotChanges[0].entry,'pick');
  const check=prompts.find(p=>p.includes('crosshair'));
  assert.match(check,/Preferences sidebar/);
  assert.doesNotMatch(check,/Look below System/);
  assert.match(prompts.find(p=>p.startsWith('Diagnose')),/Look below System/);
});

test('AI hot repair cannot add a route or modify later steps without a new review', async t => {
  const {runner,rpc,reply,trace,start,clicks,stop,store} = await aiHotFixture(t);
  reply.plan=layoutPlan;
  reply.screen=()=> 'FAIL\nClipped sidebar';
  const r=await start();
  await waitFor(()=>suspended(runner,r));
  await hot(rpc,'ai',r);
  await waitFor(()=>r.awaiting?.analysis==='ready' && !r.awaiting.hot.ai);
  assert.equal(r.status,'paused');
  assert.equal(r.workflowId,'ai-hot');
  assert.equal(r.hotChanges,undefined);
  assert.equal(keyPresses(trace),1);
  assert.equal(clicks(),0);
  const draft=await store.loadFlow(r.repairs[0].candidateId);
  assert.equal(draft.nodes.reveal_pick.config.target,'Maximize');
  assert.match(r.awaiting.analysisMessage,/approval/);
  await stop(r);
});

test('AI hot repair never attempts a second fix for the same blocked step or resends a shortcut',async t=>{
  const {runner,rpc,reply,trace,start,stop,prompts}=await aiHotFixture(t);
  reply.screen=()=> 'FAIL\nWrong foreground';
  const r=await start();
  await waitFor(()=>suspended(runner,r));
  const id=r.awaiting.hot.id;
  await hot(rpc,'ai',r);
  await waitFor(()=>suspended(runner,r)&&r.awaiting.hot.id!==id);
  assert.equal(r.awaiting.hot.ai,undefined);
  assert.match(r.awaiting.analysisMessage,/limit/);
  assert.equal(runner.runtimes.get(r.id).autoTimer,undefined);
  assert.equal((await rpc('run.hot.ai',{id:r.id,pause:r.awaiting.hot.id})).ok,false);
  assert.equal(keyPresses(trace),1);
  assert.equal(prompts.filter(p=>p.startsWith('Diagnose')).length,1);
  await stop(r);
});

test('manual input, cancellation or abort invalidates a late AI hot repair before it can resume',async t=>{
  const {runner,rpc,reply,start,stop,store,recorder,device,clicks}=await aiHotFixture(t);
  reply.screen=p=>p.startsWith('Find the requested')?'{"status":"blocked"}':undefined;
  for (const action of ['manual','cancel','abort']) {
    let release;
    reply.repair=()=>new Promise(resolve=>{release=resolve;});
    const r=await start();
    await waitFor(()=>suspended(runner,r));
    await hot(rpc,'ai',r);
    await waitFor(()=>!!release);
    if(action==='manual') await recorder.send(device,[['mouse_abs',0,10,10]],'panel',()=>{});
    else if(action==='cancel') await hot(rpc,'stop',r);
    else await stop(r);
    release({reason:'Correction',edits:[{id:'pick',context:'Below System'}]});
    await new Promise(res=>setTimeout(res,60));
    assert.equal(clicks(),0);
    assert.equal(r.hotChanges,undefined);
    assert.equal((await store.listWorkflows()).length,1);
    if(action!=='abort') {
      assert.equal(r.status,'paused');
      assert.equal(r.awaiting.hot.ai,action==='cancel'?'available':undefined);
      if(action==='cancel') assert.equal(r.autoHot,false);
      await stop(r);
    }
  }
});

test('AI hot repair can refine a generated navigation guard after its click, without repeating the action',async t=>{
  const {compileRepair}=await import('../dist/host/flow/repair.js');
  const {runner,rpc,reply,start,stop,flows,store,clicks,prompts}=await aiHotFixture(t);
  const original=await store.loadFlow('ai-hot');
  const {document}=compileRepair(original,JSON.stringify(layoutPlan));
  document.nodes.reveal_pick.verify={...document.nodes.reveal_pick.verify,settleMs:0,pollMs:2000,timeoutSec:1};
  await flows.save({id:'ai-hot',document,strict:true});
  const step=layoutPlan.edits[1];
  reply.plan={reason:'Check the navigation result',edits:[{id:'pick',prepareBefore:{...step.prepareBefore,ready:'Preferences window is maximized'}}]};
  reply.screen=prompt=>prompt.startsWith('Classify')?'{"label":"needed","reason":"Narrow window"}':
    prompt.startsWith('You are a strict')&&prompt.includes('Tools visible')?'FAIL\nClipped':undefined;
  const r=await start();
  await waitFor(()=>suspended(runner,r));
  assert.equal(r.awaiting.nodeId,'reveal_pick');
  assert.equal(clicks(),1);
  await hot(rpc,'ai',r);
  await waitFor(()=>!runner.activeRun()||suspended(runner,r)&&r.awaiting?.hot?.ai!=='pending');
  assert.equal(r.status,'succeeded',r.awaiting?.analysisMessage||r.reason);
  assert.equal(clicks(),2,'one navigation and one business click');
  assert.equal(prompts.filter(s=>s.startsWith('Classify')).length,1);
  const result=await store.loadFlow(r.workflowId);
  assert.equal(result.nodes.prepare_pick.config.labels.ready,'Preferences window is maximized');
  assert.equal(result.nodes.reveal_pick.verify.prompt,result.nodes.prepare_pick.config.labels.ready);
  assert.equal(result.nodes.reveal_pick.config.target,step.prepareBefore.target);
});

test('one live AI diagnosis corrects the navigation check and prepares the hidden target on the same route', async t=>{
  const {runner,store,reply,prompts,start,clicks,trace,attachments}=await aiHotFixture(t);
  const initial=await store.readWorkflowYaml('ai-hot');
  reply.plan={reason:'The foreground window is narrow',viewBefore:'maximize_window',
    edits:[{id:'open',verify:'Preferences window is open'}]};
  reply.screen=p=>p.startsWith('Classify')?'{"label":"needed","reason":"Narrow window with a maximize control"}':
    p.startsWith('You are a strict') && p.includes('with Tools visible') ? 'FAIL\nWindow open, pane hidden':undefined;
  const r=await start(true, false);
  for(let i=0;i<350 && runner.activeRun() && (!suspended(runner,r)||r.awaiting?.hot?.ai==='pending');i++)
    await new Promise(resolve=>setTimeout(resolve,20));
  assert.equal(r.status,'succeeded',r.awaiting?.analysisMessage ?? r.reason);
  assert.equal(r.hotChanges.length,1);
  assert.equal(r.repairs.length,1);
  assert.equal(r.repairs[0].changes.length,2);
  assert.equal(prompts.filter(p=>p.startsWith('Diagnose')).length,1);
  assert.equal(attachments.length,prompts.length,'every live call, including repair, has its own visual evidence');
  assert.equal(keyPresses(trace),1);
  assert.equal(clicks(),2);
  assert.deepEqual(r.trace.map(t=>t.nodeId),['open','prepare_pick','reveal_pick','pick','done']);
  assert.equal(r.route,undefined);
  assert.equal(await store.readWorkflowYaml('ai-hot'),initial);
});

test('a generated visibility guard runs before an unclicked target and never clicks a layout control when already ready', async t=>{
  const {runner,reply,start,prompts,clicks,trace}=await aiHotFixture(t);
  reply.plan={reason:'The side panel may be collapsed',viewBefore:'expand_navigation',edits:[]};
  let missing=true;
  reply.screen=p=>{
    if(p.startsWith('Classify')) return '{"label":"ready","reason":"Panel open"}';
    if(p.startsWith('Find the requested') && missing){missing=false;return '{"status":"blocked"}';}
  };
  const r=await start(true, false);
  for(let i=0;i<350 && runner.activeRun() && (!suspended(runner,r)||r.awaiting?.hot?.ai==='pending');i++)
    await new Promise(resolve=>setTimeout(resolve,20));
  assert.equal(r.status,'succeeded',r.awaiting?.analysisMessage ?? r.reason);
  assert.equal(r.hotChanges[0].entry,'prepare_pick');
  assert.deepEqual(r.trace.map(t=>t.nodeId),['open','prepare_pick','pick','done']);
  assert.equal(keyPresses(trace),1);
  assert.equal(clicks(),1);
  assert.match(prompts.find(p=>p.startsWith('Diagnose')),/recent.*open/);
});

test('an unattended proposal cannot undo a previously accepted prerequisite or create a second route',async t=>{
  const {compileRepair}=await import('../dist/host/flow/repair.js');
  const {runner,reply,flows,store,start,stop,prompts}=await aiHotFixture(t);
  const {document}=compileRepair(await store.loadFlow('ai-hot'),JSON.stringify(layoutPlan));
  await flows.save({id:'ai-hot',document,strict:true});
  reply.plan={reason:'Do not need this',edits:[{id:'pick',pathBefore:[]}]};
  reply.screen=prompt=>prompt.startsWith('Classify')?'{"label":"needed","reason":"narrow"}':
    prompt.startsWith('Find the requested')?'{"status":"unique","x":0.5,"y":0.4,"navigation":false}':undefined;
  const r=await start(true, false);
  await waitFor(()=>r.awaiting?.analysis==='none');
  assert.equal(r.status,'paused');
  assert.match(r.awaiting.analysisMessage,/保留确认过的前置步骤/);
  assert.equal(r.repairs,undefined);
  assert.equal(r.hotChanges,undefined);
  assert.equal((await store.listWorkflows()).length,1);
  assert.match(prompts.find(p=>p.startsWith('Find the requested')), /maximizing/);
  await stop(r);
});

test('hot repair can resolve a fourth independent obstruction while retaining the original goal and all visit limits',async t=>{
  const doc=structuredClone(layoutDraft);
  doc.nodes.pick.verify.settleMs=0;
  for(let i=1;i<=4;i++) {
    const id='link'+i;
    doc.nodes[id]={type:'shortcut',config:{keys:['MetaLeft','KeyI']},verify:{...layoutDraft.nodes.open.verify,prompt:'Old check '+i},next:{next:'go'+i}};
    doc.nodes['go'+i]={...doc.nodes.pick,next:{next:i===4?'done':'link'+(i+1)}};
  }
  doc.start='link1';
  delete doc.nodes.open;
  delete doc.nodes.pick;
  const {runner,start,reply,trace,prompts}=await aiHotFixture(t,doc);
  let seq=0;
  reply.repair=()=>({reason:'Refine navigation',edits:[{id:'link'+(++seq),verify:'New check '+seq}]});
  reply.screen=p=>p.includes('Success condition: Old check')?'FAIL\nToo specific':undefined;
  const r=await start(true, false);
  for(let i=0;i<450&&runner.activeRun()&&(!suspended(runner,r)||r.awaiting?.hot?.ai==='pending');i++)await new Promise(resolve=>setTimeout(resolve,20));
  assert.equal(r.status,'succeeded',r.reason);
  assert.equal(keyPresses(trace),4);
  assert.equal(r.hotChanges.length,4);
  assert.equal(r.route,undefined);
  assert.equal(prompts.filter(p=>p.startsWith('Diagnose')).length,4);
});

test('strict replay refuses automatic hot-repair authorization before a run starts, while assisted debug can opt in', async t => {
  const {runner,rpc,device,store,reply}=await aiHotFixture(t);
  const original=await store.readWorkflowYaml('ai-hot');
  const rejected=await rpc('run.start',{workflowId:'ai-hot',deviceId:device.id,strictReplay:true,expected:'Tools open',autoHot:true});
  assert.equal(rejected.ok,false);
  assert.equal(rejected.error.code,'kvmflow/HOT_INCOMPATIBLE');
  assert.match(rejected.error.message,/严格试跑不接受自动热修复授权/);
  assert.equal(runner.activeRun(),undefined);
  assert.equal(await store.readWorkflowYaml('ai-hot'),original);
  reply.screen=()=> 'FAIL\nUnexpected screen';
  let release;
  reply.repair=()=>new Promise(resolve=>{release=resolve;});
  const r=await runner.start('ai-hot',device.id,{autoHot:true});
  assert.equal(r.autoHot,true);
  assert.equal(r.route,undefined);
  await waitFor(()=>suspended(runner,r)&&!!release);
  assert.equal(r.awaiting.hot.ai,'pending');
  await runner.control(r.id,'abort');
  release({reason:'Obsolete repair',edits:[]});
  await waitFor(()=>!runner.activeRun());
});

test('a slow business result can only be rechecked under the unchanged contract, never resubmitted',async t=>{
  const {runner,services,device,flows,trace}=await setup(t);
  const doc={version:2,name:'Submit',start:'submit',limits:{actionSettleMs:0},nodes:{
    submit:{type:'key',config:{key:'Enter'},verify:{mode:'vision',prompt:'Exact response',settleMs:0,pollMs:2000,timeoutSec:1},next:{next:'done'}},
    done:{type:'end',config:{result:'success'}}
  }};
  await flows.save({id:'slow-submit',document:doc,strict:true});
  const prompts=[];
  services.llm.stream=async function*(request){
    assert.ok(request.tools===undefined || (request.tools.length===1 && request.tools[0].name==='verify_screen'));
    prompts.push(request.messages[0].content[0].text);
    yield {type:'text-delta',text:prompts.length===1?'FAIL\nLoading':'PASS\nReady'};
  };
  const r=await runner.start('slow-submit',device.id,{autoHot:true});
  await waitFor(()=>!runner.activeRun() || suspended(runner,r));
  assert.equal(r.status,'succeeded');
  assert.equal(r.hotChanges,undefined);
  assert.equal(keyPresses(trace),1);
  assert.equal(prompts.filter(p=>p.includes('Success condition: Exact response')).length,2);
  assert.equal(prompts.length,2,'assisted debug has no strict-trial final verification');
  assert.equal(r.route,undefined);
});

test('an expanded navigation pane that still clips the target can escalate once to maximization without changing the business action', async t=>{
  const {runner,start,reply,clicks,trace,store,prompts}=await aiHotFixture(t);
  const original=await store.readWorkflowYaml('ai-hot');
  let diagnosis=0;
  reply.repair=()=>({reason:'Clipped target',edits:[],viewBefore:++diagnosis===1?'expand_navigation':'maximize_window'});
  reply.screen=p=>{
    if(p.startsWith('Classify'))return '{"label":"needed","reason":"Action visible"}';
    if(p.startsWith('Find the requested') && p.includes('"target":"Tools"') && diagnosis<2)
      return '{"status":"blocked","reason":"Clipped at bottom"}';
  };
  const r=await start(true, false);
  for(let i=0;i<550&&runner.activeRun()&&(!suspended(runner,r)||r.awaiting?.hot?.ai==='pending');i++)await new Promise(resolve=>setTimeout(resolve,20));
  assert.equal(r.status,'succeeded',r.awaiting?.analysisMessage??r.reason);
  assert.equal(diagnosis,2);
  assert.deepEqual(r.hotChanges.map(c=>[c.nodeId,c.entry,c.automatic]),[['pick','prepare_pick',true],['pick','prepare_pick',true]]);
  assert.equal(keyPresses(trace),1);
  assert.equal(clicks(),3);
  assert.match(prompts.filter(p=>p.startsWith('Diagnose')).at(-1),/Never click the pane again/);
  const doc=await store.loadFlow(r.workflowId);
  assert.match(doc.nodes.reveal_pick.config.target,/Maximize window/);
  assert.equal(doc.nodes.pick.config.target,'Tools');
  assert.equal(doc.nodes.prepare_pick.next.ready,'pick');
  assert.equal(doc.nodes.prepare_pick.next.unknown,'inspect_pick');
  assert.equal(await store.readWorkflowYaml('ai-hot'),original);
  assert.equal(r.route,undefined);
  const {viewChoices}=await import('../dist/host/flow/repair-path.js');
  assert.deepEqual(viewChoices(doc,doc.nodes.pick),[],'no reversal to pane or repeated maximization');
});

test('after cancelling automatic repair, the operator can apply an assisted preview and keep going with a single approval', async t=>{
  const {runner,rpc,start,reply,trace,clicks,prompts}=await aiHotFixture(t);
  let release;
  reply.repair=()=>new Promise(resolve=>{release=resolve});
  reply.screen=prompt=>prompt.includes('Success condition: Preferences open with Tools visible')?'FAIL\nClipped':undefined;
  const r=await start(true, false);
  await waitFor(()=>suspended(runner,r)&&!!release);
  await hot(rpc,'stop',r);
  release({reason:'Obsolete repair',edits:[]});
  assert.equal(r.autoHot,false);
  assert.equal(r.awaiting.hot.ai,'available');
  delete reply.repair;
  const preview=await rpc('run.repair.preview',{id:r.id,hint:'Only check the window'});
  assert.ok(preview.value?.ticket);
  const args={id:r.id,pause:r.awaiting.hot.id,ticket:preview.value.ticket};
  assert.equal((await rpc('run.repair.apply',{...args,pause:'stale'})).ok,false);
  const res=await Promise.all([rpc('run.repair.apply',args),rpc('run.repair.apply',args)]);
  assert.equal(res.filter(x=>x.ok).length,1,JSON.stringify(res.map(x=>x.error)));
  await waitFor(()=>!runner.activeRun()||suspended(runner,r));
  assert.equal(r.status,'succeeded',r.reason);
  assert.equal(r.autoHot,true);
  assert.equal(r.repairs.length,1);
  assert.equal(r.hotChanges[0].reviewedRepair,true);
  assert.equal(keyPresses(trace),1);
  assert.equal(clicks(),1);
  assert.equal(prompts.filter(p=>p.startsWith('Diagnose')).length,2);
  assert.equal((await rpc('run.repair.apply',args)).ok,false);
});

test('a saved assisted draft is resumable only while it matches the displayed changes and the original pause', async t=>{
  const {runner,flows,rpc,start,reply,trace,clicks,stop}=await aiHotFixture(t);
  for(const tamper of [true,false]){
    let fixed=false;
    reply.screen=p=>p.startsWith('Find the requested')&&!fixed?'{"status":"blocked"}':
      p.startsWith('Classify')?'{"label":"ready","reason":"Window maximized"}':undefined;
    reply.plan={reason:'Clipping',edits:[layoutPlan.edits[1]]};
    const r=await start();
    await waitFor(()=>suspended(runner,r));
    const preview=await rpc('run.repair.preview',{id:r.id,hint:'Maximize when needed'});
    const saved=await rpc('run.repair.save',{id:r.id,ticket:preview.value.ticket});
    const draft=saved.value.id;
    assert.equal(r.status,'paused');
    assert.equal(r.awaiting.analysis,'ready');
    assert.equal(clicks(),0);
    if(tamper)await flows.patch(draft,[{op:'update_node',id:'pick',config:{target:'Another target'}}]);
    fixed=true;
    const args={id:r.id,pause:r.awaiting.hot.id,workflowId:draft};
    const result=await rpc('run.repair.apply',args);
    assert.equal(result.ok,!tamper,JSON.stringify(result.error));
    if(tamper){
      assert.equal(r.status,'paused');
      assert.equal(r.hotChanges,undefined);
      assert.equal(clicks(),0);
      await stop(r);
    }else{
      await waitFor(()=>!runner.activeRun()||suspended(runner,r));
      assert.equal(r.status,'succeeded',r.reason);
      assert.deepEqual(r.trace.map(t=>t.nodeId),['open','prepare_pick','pick','done']);
      assert.equal(clicks(),1);
      assert.equal(keyPresses(trace),2);
    }
  }
});
